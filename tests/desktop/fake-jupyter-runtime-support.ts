import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFakeInterpreter } from "./fake-interpreter.js";

export interface FakeJupyterRuntime {
  pythonPath: string;
  requestLedgerPath: string;
  spawnLedgerPath: string;
}

export interface BarrieredFakeJupyterRuntime extends FakeJupyterRuntime {
  attestationAuditPath: string;
  attestationEmissionReleasePath: string;
  attestationReleasePath: string;
  candidateJournalPath: string;
  consumptionLedgerPath: string;
  consumptionReleasePath: string;
  httpReadyPath: string;
  spawnedPath: string;
}

export interface RecoveringFailureFakeJupyterRuntime extends FakeJupyterRuntime {
  attestationAuditPath: string;
  consumptionLedgerPath: string;
  invocationPath: string;
}

export interface SelfInvalidatingFakeJupyterRuntime extends FakeJupyterRuntime {
  consumptionLedgerPath: string;
  parkedExecutablePath: string;
  validationJournalPath: string;
  validationSignalPath: string;
}

export type FakeRuntimeAttestationMode =
  | "valid"
  | "missing"
  | "schemaVersion"
  | "challenge"
  | "pid"
  | "configSha256"
  | "configIdentity.canonicalPath"
  | "configIdentity.dev"
  | "configIdentity.ino"
  | "runtimeIdentity.canonicalPath"
  | "runtimeIdentity.dev"
  | "runtimeIdentity.ino"
  | "workspaceIdentity.canonicalPath"
  | "workspaceIdentity.dev"
  | "workspaceIdentity.ino"
  | "kernelsIdentity.canonicalPath"
  | "kernelsIdentity.dev"
  | "kernelsIdentity.ino"
  | "jupyterRuntimeIdentity.canonicalPath"
  | "jupyterRuntimeIdentity.dev"
  | "jupyterRuntimeIdentity.ino"
  | "analysisKernelJsonSha256";

export function writeFakeJupyterRuntime(root: string): FakeJupyterRuntime {
  const pythonName = "fake-jupyter-python";
  const serverPath = join(root, "fake-jupyter-server.py");
  const spawnLedgerPath = join(root, "fake-jupyter-spawns.jsonl");
  const requestLedgerPath = join(root, "fake-jupyter-requests.jsonl");
  if (process.platform === "win32") {
    const pythonPath = writeFakeInterpreter(root, pythonName, [
      "const crypto = require('node:crypto');",
      "const fs = require('node:fs');",
      "const http = require('node:http');",
      "const path = require('node:path');",
      `const spawnLedgerPath = ${JSON.stringify(spawnLedgerPath)};`,
      `const requestLedgerPath = ${JSON.stringify(requestLedgerPath)};`,
      "const configArgument = args.find((argument) => argument.startsWith('--config='));",
      "if (!configArgument) {",
      "  if (args.join(' ').includes('metadata.version')) process.stdout.write('[]\\n');",
      "  else process.stdout.write(JSON.stringify(typeof __qdevbotFakeDiscovery === 'undefined' ? { prefix: __dirname, scripts: __dirname, paths: [__dirname], external: [] } : __qdevbotFakeDiscovery) + '\\n');",
      "  process.exit(0);",
      "}",
      "const append = (target, value) => { fs.appendFileSync(target, JSON.stringify(value) + '\\n'); };",
      "const configPath = configArgument.slice('--config='.length);",
      "const configBytes = fs.readFileSync(configPath);",
      "const config = configBytes.toString('utf8');",
      "const assignment = (pattern) => { const match = config.match(pattern); return match ? JSON.parse(match[1]) : null; };",
      "const port = Number(config.match(/^c\\.ServerApp\\.port = (\\d+)$/m)?.[1]);",
      "const workspacePath = assignment(/^c\\.LabApp\\.workspaces_dir = (.+)$/m);",
      "const settingsPath = assignment(/^c\\.LabApp\\.user_settings_dir = (.+)$/m);",
      "const docManagerSettingsPath = settingsPath ? path.join(settingsPath, '@jupyterlab', 'docmanager-extension', 'plugin.jupyterlab-settings') : null;",
      "const docManagerSettings = docManagerSettingsPath ? JSON.parse(fs.readFileSync(docManagerSettingsPath, 'utf8')) : null;",
      "const runtimePath = path.dirname(configPath);",
      "const kernelsPath = path.join(runtimePath, 'jupyter-path', 'kernels');",
      "const jupyterRuntimePath = path.join(runtimePath, 'jupyter-runtime');",
      "const analysisKernelJsonPath = path.join(kernelsPath, 'qdevbot-analysis', 'kernel.json');",
      "const identity = (target) => { const value = fs.statSync(target, { bigint: true }); return { canonicalPath: fs.realpathSync.native(target), dev: value.dev.toString(), ino: value.ino.toString() }; };",
      "const challenge = process.env.QDEVBOT_RUNTIME_ATTESTATION_CHALLENGE;",
      "const attestationFd = process.env.QDEVBOT_RUNTIME_ATTESTATION_FD;",
      "if (challenge && attestationFd) {",
      "  const attestation = { schemaVersion: 1, challenge, pid: process.pid, configSha256: crypto.createHash('sha256').update(configBytes).digest('hex'), runtimeIdentity: identity(runtimePath), configIdentity: identity(configPath), workspaceIdentity: identity(workspacePath), kernelsIdentity: identity(kernelsPath), jupyterRuntimeIdentity: identity(jupyterRuntimePath), analysisKernelJsonSha256: crypto.createHash('sha256').update(fs.readFileSync(analysisKernelJsonPath)).digest('hex') };",
      "  fs.writeFileSync(Number(attestationFd), JSON.stringify(attestation) + '\\n');",
      "}",
      "append(spawnLedgerPath, { pid: process.pid, cwd: process.cwd(), configPath, configSha256: crypto.createHash('sha256').update(configBytes).digest('hex'), workspacePath, settingsPath, docManagerSettingsPath, docManagerSettings, runtimeIdentity: identity(runtimePath), configIdentity: identity(configPath), workspaceIdentity: identity(workspacePath), settingsIdentity: identity(settingsPath), docManagerSettingsIdentity: identity(docManagerSettingsPath) });",
      "const server = http.createServer((request, response) => {",
      "  append(requestLedgerPath, { pid: process.pid, method: request.method, path: request.url });",
      "  if (request.method === 'GET') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}'); return; }",
      "  response.writeHead(204); response.end();",
      "  if (request.method === 'POST' && request.url === '/api/shutdown') setImmediate(() => server.close(() => process.exit(0)));",
      "});",
      "server.listen(port, '127.0.0.1');",
    ].join("\n"));
    return { pythonPath, requestLedgerPath, spawnLedgerPath };
  }
  const pythonPath = join(root, pythonName);
  writeFileSync(serverPath, [
    "import hashlib, http.server, json, os, pathlib, re, sys, threading",
    `spawn_ledger = pathlib.Path(${JSON.stringify(spawnLedgerPath)})`,
    `request_ledger = pathlib.Path(${JSON.stringify(requestLedgerPath)})`,
    "config_path = pathlib.Path(sys.argv[1])",
    "config_bytes = config_path.read_bytes()",
    "config_text = config_bytes.decode('utf-8')",
    "port_match = re.search(r'^c\\.ServerApp\\.port = (\\d+)$', config_text, re.MULTILINE)",
    "if port_match is None: raise RuntimeError('fake Jupyter child did not receive ServerApp.port')",
    "workspace_match = re.search(r'^c\\.LabApp\\.workspaces_dir = (.+)$', config_text, re.MULTILINE)",
    "workspace_path = json.loads(workspace_match.group(1)) if workspace_match else None",
    "settings_match = re.search(r'^c\\.LabApp\\.user_settings_dir = (.+)$', config_text, re.MULTILINE)",
    "settings_path = json.loads(settings_match.group(1)) if settings_match else None",
    "doc_manager_settings_path = pathlib.Path(settings_path) / '@jupyterlab' / 'docmanager-extension' / 'plugin.jupyterlab-settings' if settings_path else None",
    "doc_manager_settings = json.loads(doc_manager_settings_path.read_text(encoding='utf-8')) if doc_manager_settings_path else None",
    "runtime_path = config_path.parent",
    "kernels_path = runtime_path / 'jupyter-path' / 'kernels'",
    "jupyter_runtime_path = runtime_path / 'jupyter-runtime'",
    "analysis_kernel_json_path = kernels_path / 'qdevbot-analysis' / 'kernel.json'",
    "def identity(path):",
    "    stat = pathlib.Path(path).stat()",
    "    return {'canonicalPath': os.path.realpath(path), 'dev': str(stat.st_dev), 'ino': str(stat.st_ino)}",
    "challenge = os.environ.get('QDEVBOT_RUNTIME_ATTESTATION_CHALLENGE')",
    "attestation_path = os.environ.get('QDEVBOT_RUNTIME_ATTESTATION_PATH')",
    "attestation_fd = os.environ.get('QDEVBOT_RUNTIME_ATTESTATION_FD')",
    "if challenge and (attestation_path or attestation_fd):",
    "    attestation = {",
    "        'schemaVersion': 1, 'challenge': challenge, 'pid': os.getpid(),",
    "        'configSha256': hashlib.sha256(config_bytes).hexdigest(),",
    "        'runtimeIdentity': identity(runtime_path),",
    "        'configIdentity': identity(config_path),",
    "        'workspaceIdentity': identity(workspace_path),",
    "        'kernelsIdentity': identity(kernels_path),",
    "        'jupyterRuntimeIdentity': identity(jupyter_runtime_path),",
    "        'analysisKernelJsonSha256': hashlib.sha256(analysis_kernel_json_path.read_bytes()).hexdigest(),",
    "    }",
    "    encoded_attestation = json.dumps(attestation, sort_keys=True).encode('utf-8')",
    "    if attestation_path:",
    "        pathlib.Path(attestation_path).write_bytes(encoded_attestation)",
    "    else:",
    "        os.write(int(attestation_fd), encoded_attestation + b'\\n')",
    "def append_json(path, value):",
    "    path.parent.mkdir(parents=True, exist_ok=True)",
    "    with path.open('a', encoding='utf-8') as handle:",
    "        handle.write(json.dumps(value, sort_keys=True) + '\\n')",
    "        handle.flush()",
    "        os.fsync(handle.fileno())",
    "append_json(spawn_ledger, {",
    "    'pid': os.getpid(),",
    "    'cwd': os.getcwd(),",
    "    'configPath': str(config_path),",
    "    'configSha256': hashlib.sha256(config_bytes).hexdigest(),",
    "    'workspacePath': workspace_path,",
    "    'settingsPath': settings_path,",
    "    'docManagerSettingsPath': str(doc_manager_settings_path) if doc_manager_settings_path else None,",
    "    'docManagerSettings': doc_manager_settings,",
    "    'runtimeIdentity': identity(runtime_path),",
    "    'configIdentity': identity(config_path),",
    "    'workspaceIdentity': identity(workspace_path),",
    "    'settingsIdentity': identity(settings_path),",
    "    'docManagerSettingsIdentity': identity(doc_manager_settings_path),",
    "})",
    "class Handler(http.server.BaseHTTPRequestHandler):",
    "    def record(self):",
    "        append_json(request_ledger, {'pid': os.getpid(), 'method': self.command, 'path': self.path})",
    "    def empty(self, status=204):",
    "        self.send_response(status)",
    "        self.end_headers()",
    "    def do_GET(self):",
    "        self.record()",
    "        body = b'{}'",
    "        self.send_response(200)",
    "        self.send_header('Content-Type', 'application/json')",
    "        self.send_header('Content-Length', str(len(body)))",
    "        self.end_headers()",
    "        self.wfile.write(body)",
    "    def do_DELETE(self):",
    "        self.record()",
    "        self.empty()",
    "    def do_POST(self):",
    "        self.record()",
    "        self.empty()",
    "        if self.path == '/api/shutdown': threading.Thread(target=self.server.shutdown, daemon=True).start()",
    "    def log_message(self, _format, *_args):",
    "        return",
    "server = http.server.ThreadingHTTPServer(('127.0.0.1', int(port_match.group(1))), Handler)",
    "server.serve_forever()",
    "server.server_close()",
    "",
  ].join("\n"), { mode: 0o600 });
  writeFileSync(pythonPath, [
    "#!/bin/sh",
    "config=''",
    "for argument in \"$@\"; do",
    "  case \"$argument\" in --config=*) config=${argument#--config=} ;; esac",
    "done",
    "if [ -z \"$config\" ]; then",
    "  case \"$*\" in",
    "    *metadata.version*) /usr/bin/printf '%s\\n' '[]' ;;",
    "    *) /usr/bin/printf '%s\\n' '{\"prefix\":\"/usr\",\"paths\":[\"/usr/lib\"],\"external\":[]}' ;;",
    "  esac",
    "  exit 0",
    "fi",
    `exec /usr/bin/python3 ${JSON.stringify(serverPath)} "$config"`,
    "",
  ].join("\n"), { mode: 0o700 });
  return { pythonPath, requestLedgerPath, spawnLedgerPath };
}

export function writeBarrieredFakeJupyterRuntime(
  root: string,
  attestationMode: FakeRuntimeAttestationMode = "valid",
  holdAttestationEmission = false,
): BarrieredFakeJupyterRuntime {
  const pythonName = "barriered-fake-jupyter";
  const spawnLedgerPath = join(root, "barriered-fake-jupyter-spawns.jsonl");
  const requestLedgerPath = join(root, "barriered-fake-jupyter-requests.jsonl");
  const consumptionLedgerPath = join(root, "barriered-fake-jupyter-consumption.jsonl");
  const attestationAuditPath = join(root, "barriered-fake-jupyter-attestation-audit.jsonl");
  const candidateJournalPath = join(root, "barriered-fake-jupyter-candidate.jsonl");
  const consumptionReleasePath = join(root, "release-barriered-fake-jupyter-consumption");
  const httpReadyPath = join(root, "barriered-fake-jupyter-http-ready");
  const attestationReleasePath = join(root, "release-barriered-fake-jupyter-attestation");
  const attestationEmissionReleasePath = join(root, "release-barriered-fake-jupyter-attestation-emission");
  const spawnedPath = join(root, "barriered-fake-jupyter-spawned");
  const pythonPath = writeFakeInterpreter(root, pythonName, [
    "const crypto = require('node:crypto');",
    "const fs = require('node:fs');",
    "const http = require('node:http');",
    `const spawnLedgerPath = ${JSON.stringify(spawnLedgerPath)};`,
    `const requestLedgerPath = ${JSON.stringify(requestLedgerPath)};`,
    `const consumptionLedgerPath = ${JSON.stringify(consumptionLedgerPath)};`,
    `const attestationAuditPath = ${JSON.stringify(attestationAuditPath)};`,
    `const candidateJournalPath = ${JSON.stringify(candidateJournalPath)};`,
    `const attestationMode = ${JSON.stringify(attestationMode)};`,
    `const consumptionReleasePath = ${JSON.stringify(consumptionReleasePath)};`,
    `const httpReadyPath = ${JSON.stringify(httpReadyPath)};`,
    `const attestationReleasePath = ${JSON.stringify(attestationReleasePath)};`,
    `const attestationEmissionReleasePath = ${JSON.stringify(attestationEmissionReleasePath)};`,
    `const holdAttestationEmission = ${JSON.stringify(holdAttestationEmission)};`,
    `const spawnedPath = ${JSON.stringify(spawnedPath)};`,
    "const append = (path, value) => fs.appendFileSync(path, JSON.stringify(value) + '\\n');",
    "const atomicWrite = (target, value) => { const temporary = target + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp'; fs.writeFileSync(temporary, value); fs.renameSync(temporary, target); };",
    "const configArgument = process.argv.find((argument) => argument.startsWith('--config='));",
    "if (!configArgument) {",
    "  if (process.argv.join(' ').includes('metadata.version')) process.stdout.write('[]\\n');",
    "  else process.stdout.write(JSON.stringify(typeof __qdevbotFakeDiscovery === 'undefined' ? { prefix: __dirname, scripts: __dirname, paths: [__dirname], external: [] } : __qdevbotFakeDiscovery) + '\\n');",
    "  process.exit(0);",
    "}",
    "const configPath = configArgument.slice('--config='.length);",
    "append(spawnLedgerPath, { pid: process.pid, configPath, phase: 'spawned-before-config-open', pythonDontWriteBytecode: process.env.PYTHONDONTWRITEBYTECODE || null });",
    "append(candidateJournalPath, { phase: 'child-spawned', pid: process.pid, configPath });",
    "atomicWrite(spawnedPath, JSON.stringify({ pid: process.pid, configPath }));",
    "const waitForConsumption = setInterval(() => {",
    "  if (!fs.existsSync(consumptionReleasePath)) return;",
    "  clearInterval(waitForConsumption);",
    "  if (!fs.existsSync(configPath)) {",
    "    append(consumptionLedgerPath, { pid: process.pid, configPath, status: 'config-missing' });",
    "    process.exit(41);",
    "  }",
    "  const configBytes = fs.readFileSync(configPath);",
    "  const config = configBytes.toString('utf8');",
    "  const workspaceAssignment = config.match(/^c\\.LabApp\\.workspaces_dir = (.+)$/m)?.[1];",
    "  const workspacePath = workspaceAssignment === undefined ? null : JSON.parse(workspaceAssignment);",
    "  const runtimePath = require('node:path').dirname(configPath);",
    "  const identity = (path) => {",
    "    const stat = fs.statSync(path, { bigint: true });",
    "    return { canonicalPath: fs.realpathSync.native(path), dev: stat.dev.toString(), ino: stat.ino.toString() };",
    "  };",
    "  const record = {",
    "    pid: process.pid,",
    "    status: 'consumed',",
    "    configPath,",
    "    configSha256: crypto.createHash('sha256').update(configBytes).digest('hex'),",
    "    workspacePath,",
    "    runtimeIdentity: identity(runtimePath),",
    "    configIdentity: identity(configPath),",
    "    workspaceIdentity: identity(workspacePath),",
    "  };",
    "  append(consumptionLedgerPath, record);",
    "  append(candidateJournalPath, { phase: 'config-consumed', pid: process.pid, configPath, configSha256: record.configSha256 });",
    "  const kernelsPath = require('node:path').join(runtimePath, 'jupyter-path', 'kernels');",
    "  const jupyterRuntimePath = require('node:path').join(runtimePath, 'jupyter-runtime');",
    "  const analysisKernelJsonPath = require('node:path').join(kernelsPath, 'qdevbot-analysis', 'kernel.json');",
    "  const port = Number(config.match(/^c\\.ServerApp\\.port = (\\d+)$/m)?.[1]);",
    "  const server = http.createServer((request, response) => {",
    "    append(requestLedgerPath, { pid: process.pid, method: request.method, path: request.url });",
    "    if (request.url === '/api/shutdown' && request.method === 'POST') {",
    "      response.writeHead(204); response.end(); setImmediate(() => server.close(() => process.exit(0))); return;",
    "    }",
    "    response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}');",
    "  });",
    "  server.listen(port, '127.0.0.1', () => {",
    "    atomicWrite(httpReadyPath, JSON.stringify({ pid: process.pid, port }));",
    "    append(candidateJournalPath, { phase: 'http-ready', pid: process.pid, configPath, port });",
    "    const waitForAttestation = setInterval(() => {",
    "      if (!fs.existsSync(attestationReleasePath)) return;",
    "      clearInterval(waitForAttestation);",
    "      const challenge = process.env.QDEVBOT_RUNTIME_ATTESTATION_CHALLENGE || null;",
    "      const attestationPath = process.env.QDEVBOT_RUNTIME_ATTESTATION_PATH || null;",
    "      const attestationFd = process.env.QDEVBOT_RUNTIME_ATTESTATION_FD || null;",
    "      const validAttestation = challenge && (attestationPath || attestationFd) ? {",
    "        schemaVersion: 1, challenge, pid: process.pid, configSha256: record.configSha256,",
    "        runtimeIdentity: record.runtimeIdentity, configIdentity: record.configIdentity, workspaceIdentity: record.workspaceIdentity,",
    "        kernelsIdentity: identity(kernelsPath), jupyterRuntimeIdentity: identity(jupyterRuntimePath),",
    "        analysisKernelJsonSha256: crypto.createHash('sha256').update(fs.readFileSync(analysisKernelJsonPath)).digest('hex'),",
    "      } : null;",
    "      const attestation = validAttestation === null ? null : JSON.parse(JSON.stringify(validAttestation));",
    "      const corruptIdentity = (name, field) => {",
    "        if (field === 'canonicalPath') attestation[name][field] = attestation[name][field] + '.forged';",
    "        else attestation[name][field] = (BigInt(attestation[name][field]) + 1n).toString();",
    "      };",
    "      if (attestation) {",
    "        if (attestationMode === 'schemaVersion') attestation.schemaVersion = 2;",
    "        else if (attestationMode === 'challenge') attestation.challenge = 'wrong-' + challenge;",
    "        else if (attestationMode === 'pid') attestation.pid = process.pid + 100000;",
    "        else if (attestationMode === 'configSha256') attestation.configSha256 = '0'.repeat(64);",
    "        else if (attestationMode === 'analysisKernelJsonSha256') attestation.analysisKernelJsonSha256 = '0'.repeat(64);",
    "        else if (attestationMode.includes('.')) {",
    "          const [name, field] = attestationMode.split('.');",
    "          corruptIdentity(name, field);",
    "        }",
    "      }",
    "      const emittedAttestation = attestationMode === 'missing' ? null : attestation;",
    "      append(attestationAuditPath, { attestationMode, attestationPath, attestationFd, challenge, validAttestation, emittedAttestation });",
    "      append(candidateJournalPath, { phase: 'attestation-audited', pid: process.pid, configPath, attestationMode });",
    "      const emitAttestation = () => {",
    "        if (!emittedAttestation) return;",
    "        if (attestationPath) fs.writeFileSync(attestationPath, JSON.stringify(emittedAttestation));",
    "        else fs.writeFileSync(Number(attestationFd), JSON.stringify(emittedAttestation) + '\\n');",
    "      };",
    "      if (!holdAttestationEmission) emitAttestation();",
    "      else {",
    "        const waitForEmission = setInterval(() => {",
    "          if (!fs.existsSync(attestationEmissionReleasePath)) return;",
    "          clearInterval(waitForEmission); emitAttestation();",
    "        }, 5);",
    "      }",
    "    }, 5);",
    "  });",
    "}, 5);",
    "process.on('SIGTERM', () => process.exit(0));",
    "process.on('SIGINT', () => process.exit(0));",
    "",
  ].join("\n"));
  return {
    pythonPath,
    requestLedgerPath,
    spawnLedgerPath,
    attestationAuditPath,
    attestationEmissionReleasePath,
    attestationReleasePath,
    candidateJournalPath,
    consumptionLedgerPath,
    consumptionReleasePath,
    httpReadyPath,
    spawnedPath,
  };
}

export function writeRecoveringFailureFakeJupyterRuntime(
  root: string,
  firstFailure: "exit-before-ready" | "readiness-timeout",
): RecoveringFailureFakeJupyterRuntime {
  const pythonName = `recovering-${firstFailure}-fake-jupyter`;
  const spawnLedgerPath = join(root, `recovering-${firstFailure}-spawns.jsonl`);
  const requestLedgerPath = join(root, `recovering-${firstFailure}-requests.jsonl`);
  const invocationPath = join(root, `recovering-${firstFailure}-invocations`);
  const consumptionLedgerPath = join(root, `recovering-${firstFailure}-consumption.jsonl`);
  const attestationAuditPath = join(root, `recovering-${firstFailure}-attestation.jsonl`);
  const pythonPath = writeFakeInterpreter(root, pythonName, [
    "const fs = require('node:fs');",
    "const http = require('node:http');",
    "const crypto = require('node:crypto');",
    `const firstFailure = ${JSON.stringify(firstFailure)};`,
    `const spawnLedgerPath = ${JSON.stringify(spawnLedgerPath)};`,
    `const requestLedgerPath = ${JSON.stringify(requestLedgerPath)};`,
    `const invocationPath = ${JSON.stringify(invocationPath)};`,
    `const consumptionLedgerPath = ${JSON.stringify(consumptionLedgerPath)};`,
    `const attestationAuditPath = ${JSON.stringify(attestationAuditPath)};`,
    "const append = (path, value) => fs.appendFileSync(path, JSON.stringify(value) + '\\n');",
    "const configArgument = process.argv.find((argument) => argument.startsWith('--config='));",
    "if (!configArgument) {",
    "  if (process.argv.join(' ').includes('metadata.version')) process.stdout.write('[]\\n');",
    "  else process.stdout.write(JSON.stringify(typeof __qdevbotFakeDiscovery === 'undefined' ? { prefix: __dirname, scripts: __dirname, paths: [__dirname], external: [] } : __qdevbotFakeDiscovery) + '\\n');",
    "  process.exit(0);",
    "}",
    "const invocation = fs.existsSync(invocationPath) ? Number(fs.readFileSync(invocationPath, 'utf8')) + 1 : 1;",
    "fs.writeFileSync(invocationPath, String(invocation));",
    "const configPath = configArgument.slice('--config='.length);",
    "append(spawnLedgerPath, { pid: process.pid, configPath, invocation, firstFailure });",
    "const stop = (phase) => { append(spawnLedgerPath, { pid: process.pid, configPath, invocation, phase }); process.exit(0); };",
    "const lifecycleFd = Number(process.env.QDEVBOT_RUNTIME_LIFECYCLE_FD);",
    "if (Number.isInteger(lifecycleFd)) {",
    "  const lifecycle = fs.createReadStream(null, { fd: lifecycleFd, autoClose: false });",
    "  lifecycle.resume();",
    "  lifecycle.on('end', () => stop('lifecycle-closed'));",
    "  lifecycle.on('error', () => stop('lifecycle-error'));",
    "}",
    "if (invocation === 1 && firstFailure === 'exit-before-ready') process.exit(42);",
    "{",
    "  const config = fs.readFileSync(configPath, 'utf8');",
    "  const port = Number(config.match(/^c\\.ServerApp\\.port = (\\d+)$/m)?.[1]);",
    "  const workspaceAssignment = config.match(/^c\\.LabApp\\.workspaces_dir = (.+)$/m)?.[1];",
    "  const workspacePath = workspaceAssignment === undefined ? null : JSON.parse(workspaceAssignment);",
    "  append(spawnLedgerPath, { pid: process.pid, configPath, invocation, phase: 'config-consumed', workspacePath });",
    "  append(consumptionLedgerPath, { pid: process.pid, configPath, invocation, configSha256: crypto.createHash('sha256').update(config).digest('hex'), workspacePath });",
    "  const runtimePath = require('node:path').dirname(configPath);",
    "  const identity = (path) => { const stat = fs.statSync(path, { bigint: true }); return { canonicalPath: fs.realpathSync.native(path), dev: stat.dev.toString(), ino: stat.ino.toString() }; };",
    "  const challenge = process.env.QDEVBOT_RUNTIME_ATTESTATION_CHALLENGE || null;",
    "  const attestationPath = process.env.QDEVBOT_RUNTIME_ATTESTATION_PATH || null;",
    "  const attestationFd = process.env.QDEVBOT_RUNTIME_ATTESTATION_FD || null;",
    "  const kernelsPath = require('node:path').join(runtimePath, 'jupyter-path', 'kernels');",
    "  const attestation = challenge && (attestationPath || attestationFd) ? { schemaVersion: 1, challenge, pid: process.pid, configSha256: crypto.createHash('sha256').update(config).digest('hex'), runtimeIdentity: identity(runtimePath), configIdentity: identity(configPath), workspaceIdentity: identity(workspacePath), kernelsIdentity: identity(kernelsPath), jupyterRuntimeIdentity: identity(require('node:path').join(runtimePath, 'jupyter-runtime')), analysisKernelJsonSha256: crypto.createHash('sha256').update(fs.readFileSync(require('node:path').join(kernelsPath, 'qdevbot-analysis', 'kernel.json'))).digest('hex') } : null;",
    "  append(attestationAuditPath, { pid: process.pid, invocation, challenge, attestationPath, attestationFd, attestation });",
    "  if (attestation) {",
    "    if (attestationPath) fs.writeFileSync(attestationPath, JSON.stringify(attestation));",
    "    else fs.writeFileSync(Number(attestationFd), JSON.stringify(attestation) + '\\n');",
    "  }",
    "  if (invocation === 1 && firstFailure === 'readiness-timeout') {",
    "    process.on('SIGTERM', () => stop('sigterm'));",
    "    process.on('SIGINT', () => stop('sigint'));",
    "    setTimeout(() => process.exit(43), 5000);",
    "    setInterval(() => {}, 100);",
    "  } else {",
    "  const server = http.createServer((request, response) => {",
    "    append(requestLedgerPath, { pid: process.pid, method: request.method, path: request.url });",
    "    if (request.url === '/api/shutdown' && request.method === 'POST') {",
    "      response.writeHead(204); response.end(); setImmediate(() => server.close(() => process.exit(0))); return;",
    "    }",
    "    response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}');",
    "  });",
    "  server.listen(port, '127.0.0.1');",
    "  }",
    "}",
    "",
  ].join("\n"));
  return { pythonPath, requestLedgerPath, spawnLedgerPath, invocationPath, consumptionLedgerPath, attestationAuditPath };
}

export function writeSelfInvalidatingFakeJupyterRuntime(root: string): SelfInvalidatingFakeJupyterRuntime {
  const pythonName = "self-invalidating-fake-jupyter";
  const pythonPath = join(root, process.platform === "win32" ? `${pythonName}.exe` : pythonName);
  const parkedExecutablePath = join(root, "self-invalidating-fake-jupyter.validated");
  const validationSignalPath = join(root, "self-invalidating-validation.json");
  const validationJournalPath = join(root, "self-invalidating-validation.jsonl");
  const spawnLedgerPath = join(root, "self-invalidating-spawns.jsonl");
  const requestLedgerPath = join(root, "self-invalidating-requests.jsonl");
  const consumptionLedgerPath = join(root, "self-invalidating-consumption.jsonl");
  const writtenPythonPath = writeFakeInterpreter(root, pythonName, [
    "const crypto = require('node:crypto');",
    "const fs = require('node:fs');",
    "const http = require('node:http');",
    "const path = require('node:path');",
    `const executablePath = ${JSON.stringify(pythonPath)};`,
    `const parkedExecutablePath = ${JSON.stringify(parkedExecutablePath)};`,
    `const validationSignalPath = ${JSON.stringify(validationSignalPath)};`,
    `const validationJournalPath = ${JSON.stringify(validationJournalPath)};`,
    `const spawnLedgerPath = ${JSON.stringify(spawnLedgerPath)};`,
    `const requestLedgerPath = ${JSON.stringify(requestLedgerPath)};`,
    `const consumptionLedgerPath = ${JSON.stringify(consumptionLedgerPath)};`,
    "const append = (target, value) => fs.appendFileSync(target, JSON.stringify(value) + '\\n');",
    "const fileEvidence = (target) => { const stat = fs.lstatSync(target, { bigint: true }); const bytes = fs.readFileSync(target); return { path: target, dev: stat.dev.toString(), ino: stat.ino.toString(), mode: Number(stat.mode), size: Number(stat.size), sha256: crypto.createHash('sha256').update(bytes).digest('hex'), format: bytes.subarray(0, 2).toString('ascii') }; };",
    "const configArgument = process.argv.find((argument) => argument.startsWith('--config='));",
    "if (!configArgument) {",
    "  const dependencyVersionQuery = process.argv[2] === '-B' && process.argv[3] === '-c' && process.argv.length === 5;",
    "  if (dependencyVersionQuery) { process.stdout.write('[]\\n'); process.exit(0); }",
    "  const distributionArgument = process.argv.at(-1);",
    "  let distributionNames = null;",
    "  try { distributionNames = JSON.parse(distributionArgument); } catch {}",
    "  const isolatedImportRootsValidation = process.argv[2] === '-I' && process.argv[3] === '-S' && process.argv[4] === '-B' && process.argv[5] === '-c' && Array.isArray(distributionNames) && distributionNames.every((name) => typeof name === 'string');",
    "  if (!isolatedImportRootsValidation) { process.stderr.write('unexpected validation invocation\\n'); process.exit(64); }",
    "  if (!fs.existsSync(validationSignalPath)) {",
    "    append(validationJournalPath, { phase: 'validation-started', pid: process.pid, argv: process.argv.slice(2), executable: fileEvidence(executablePath) });",
    "    process.on('exit', (code) => append(validationJournalPath, { phase: 'validation-exited', pid: process.pid, code }));",
    "    const stagedPath = executablePath + '.non-executable-staged';",
    "    fs.writeFileSync(stagedPath, 'deliberately non-executable after successful validation\\n', { mode: 0o600 });",
    "    fs.writeFileSync(validationSignalPath, JSON.stringify({ phase: 'isolated-import-roots-validation-result-ready-before-executable-replacement', pid: process.pid, argv: process.argv.slice(2), executablePath, parkedExecutablePath }));",
    "    fs.renameSync(executablePath, parkedExecutablePath);",
    "    fs.renameSync(stagedPath, executablePath);",
    "    append(validationJournalPath, { phase: 'replacement-installed', pid: process.pid, executable: fileEvidence(executablePath), parkedExecutable: fileEvidence(parkedExecutablePath) });",
    "  }",
    "  process.stdout.write(JSON.stringify(typeof __qdevbotFakeDiscovery === 'undefined' ? { prefix: __dirname, scripts: __dirname, paths: [__dirname], external: [] } : __qdevbotFakeDiscovery) + '\\n');",
    "  process.exit(0);",
    "}",
    "const configPath = configArgument.slice('--config='.length);",
    "const configBytes = fs.readFileSync(configPath);",
    "const config = configBytes.toString('utf8');",
    "const workspaceAssignment = config.match(/^c\\.LabApp\\.workspaces_dir = (.+)$/m)?.[1];",
    "const workspacePath = workspaceAssignment === undefined ? null : JSON.parse(workspaceAssignment);",
    "const runtimePath = path.dirname(configPath);",
    "const identity = (target) => { const stat = fs.statSync(target, { bigint: true }); return { canonicalPath: fs.realpathSync.native(target), dev: stat.dev.toString(), ino: stat.ino.toString() }; };",
    "append(spawnLedgerPath, { pid: process.pid, configPath, workspacePath });",
    "append(consumptionLedgerPath, { pid: process.pid, configPath, workspacePath, configSha256: crypto.createHash('sha256').update(configBytes).digest('hex') });",
    "const challenge = process.env.QDEVBOT_RUNTIME_ATTESTATION_CHALLENGE || null;",
    "const attestationPath = process.env.QDEVBOT_RUNTIME_ATTESTATION_PATH || null;",
    "const attestationFd = process.env.QDEVBOT_RUNTIME_ATTESTATION_FD || null;",
    "if (challenge && (attestationPath || attestationFd)) {",
    "  const kernelsPath = path.join(runtimePath, 'jupyter-path', 'kernels');",
    "  const attestation = { schemaVersion: 1, challenge, pid: process.pid, configSha256: crypto.createHash('sha256').update(configBytes).digest('hex'), runtimeIdentity: identity(runtimePath), configIdentity: identity(configPath), workspaceIdentity: identity(workspacePath), kernelsIdentity: identity(kernelsPath), jupyterRuntimeIdentity: identity(path.join(runtimePath, 'jupyter-runtime')), analysisKernelJsonSha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(kernelsPath, 'qdevbot-analysis', 'kernel.json'))).digest('hex') };",
    "  if (attestationPath) fs.writeFileSync(attestationPath, JSON.stringify(attestation));",
    "  else fs.writeFileSync(Number(attestationFd), JSON.stringify(attestation) + '\\n');",
    "}",
    "const port = Number(config.match(/^c\\.ServerApp\\.port = (\\d+)$/m)?.[1]);",
    "const server = http.createServer((request, response) => {",
    "  append(requestLedgerPath, { pid: process.pid, method: request.method, path: request.url });",
    "  if (request.url === '/api/shutdown' && request.method === 'POST') { response.writeHead(204); response.end(); setImmediate(() => server.close(() => process.exit(0))); return; }",
    "  response.writeHead(200, { 'content-type': 'application/json' }); response.end('{}');",
    "});",
    "server.listen(port, '127.0.0.1');",
    "process.on('SIGTERM', () => process.exit(0));",
    "process.on('SIGINT', () => process.exit(0));",
    "",
  ].join("\n"));
  if (writtenPythonPath !== pythonPath) throw new Error("Fake Jupyter interpreter path changed unexpectedly.");
  return {
    pythonPath,
    parkedExecutablePath,
    validationJournalPath,
    validationSignalPath,
    spawnLedgerPath,
    requestLedgerPath,
    consumptionLedgerPath,
  };
}
