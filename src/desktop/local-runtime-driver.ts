import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { InstrMCPAdapter, unwrapMCPResult } from "../mcp/instrmcp-adapter.js";
import type {
  DesktopMcpEndpoint,
  DesktopStationControlDescriptorV1,
  DesktopStationHealth,
} from "./contract.js";
import type { DesktopLiveObservabilitySnapshot, DesktopRuntimeDriver } from "./lifecycle-supervisor.js";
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

const LOCAL_MCP_PORT = 8123;
const START_TIMEOUT_MS = 45_000;
const CODE_OSS_WEBVIEW_FRAME_ANCESTOR = "https://*.vscode-cdn.net";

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

function parseSnapshot(projectPath: string, snapshotId: string): DesktopStationSnapshot {
  const path = join(projectPath, ".qdevbot", "station-snapshots", snapshotId, "snapshot.json");
  if (!existsSync(path)) throw new Error(`Frozen Station snapshot is missing: ${snapshotId}`);
  const snapshot = JSON.parse(readFileSync(path, "utf8")) as DesktopStationSnapshot;
  const snapshotRoot = resolve(dirname(path));
  const isInsideSnapshot = (candidate: string) => {
    const absolute = resolve(candidate);
    return absolute === snapshotRoot || absolute.startsWith(`${snapshotRoot}/`);
  };
  const fileHash = (candidate: string) => createHash("sha256").update(readFileSync(candidate)).digest("hex");
  if (
    snapshot.snapshotId !== snapshotId
    || resolve(snapshot.manifestPath) !== resolve(path)
    || !isInsideSnapshot(snapshot.profilePath)
    || !isInsideSnapshot(snapshot.controlDescriptorPath)
    || !existsSync(snapshot.profilePath)
    || !existsSync(snapshot.controlDescriptorPath)
    || fileHash(snapshot.profilePath) !== snapshot.profileHash
    || fileHash(snapshot.controlDescriptorPath) !== snapshot.controlDescriptorHash
    || !Array.isArray(snapshot.driverSources)
    || snapshot.driverSources.some((driver) => (
      !isInsideSnapshot(driver.path)
      || !existsSync(driver.path)
      || fileHash(driver.path) !== driver.sha256
    ))
  ) {
    throw new Error(`Frozen Station snapshot is invalid: ${snapshotId}`);
  }
  const descriptor = JSON.parse(readFileSync(snapshot.controlDescriptorPath, "utf8")) as unknown;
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
  return snapshot;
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

function writeKernelSpec(
  kernelsRoot: string,
  kernelName: string,
  pythonPath: string,
  mode: "control" | "analysis",
  snapshot?: DesktopStationSnapshot,
  bindingNonce?: string,
  environment?: Record<string, string>,
): void {
  const directory = join(kernelsRoot, "kernels", kernelName);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const argv = [pythonPath, "-m", "ipykernel_launcher", "-f", "{connection_file}"];
  if (mode === "control") argv.push("--IPKernelApp.exec_files={resource_dir}/qdevbot_startup.py");
  writeFileSync(join(directory, "kernel.json"), `${JSON.stringify({
    argv,
    display_name: mode === "control" ? "QDevBot Control (InstrMCP)" : "QDevBot Analysis",
    language: "python",
    metadata: { qdevbot: { mode, stationSnapshotId: snapshot?.snapshotId } },
    ...(environment ? { env: environment } : {}),
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

  if (mode === "analysis") return;
  if (!snapshot || !bindingNonce) throw new Error("A control kernelspec requires a frozen Station snapshot and binding nonce.");
  const startup = [
    "# Generated by QDevBot Desktop for one frozen Station snapshot.",
    "def _qdevbot_start_control_runtime():",
    "    from IPython import get_ipython",
    "    import sys",
    "    from qcodes import Station",
    "    ip = get_ipython()",
    "    if ip is None:",
    "        return",
    "    try:",
    `        sys.path.insert(0, ${JSON.stringify(snapshot.driverSources.length > 0 ? dirname(snapshot.driverSources[0].path) : dirname(snapshot.profilePath))})`,
    `        station = Station(config_file=${JSON.stringify(snapshot.profilePath)})`,
    "        station.load_all_instruments()",
    "        ip.user_ns['station'] = station",
    "        for _name, _instrument in station.components.items():",
    "            ip.user_ns[_name] = _instrument",
    `        ip.user_ns['qdevbot_binding'] = ${JSON.stringify(`${snapshot.snapshotId}:${bindingNonce}`)}`,
    "        ip.run_line_magic('load_ext', 'instrmcp.extensions')",
    "        ip.run_line_magic('mcp_unsafe', '')",
    "        ip.run_line_magic('mcp_option', 'add measureit')",
    "        ip.run_line_magic('mcp_option', 'add database')",
    "        ip.run_line_magic('mcp_start', '')",
    "    except Exception as exc:",
    "        print(f'[qdevbot] control runtime failed: {exc}')",
    "try:",
    "    import asyncio",
    "    asyncio.get_event_loop().call_later(0.5, _qdevbot_start_control_runtime)",
    "except Exception:",
    "    _qdevbot_start_control_runtime()",
    "",
  ].join("\n");
  writeFileSync(join(directory, "qdevbot_startup.py"), startup, { encoding: "utf8", mode: 0o600 });
}

/** Real project-scoped JupyterLab, kernel, and InstrMCP runtime. */
export class LocalDesktopRuntimeDriver implements DesktopRuntimeDriver {
  private readonly pythonPath: string;
  private readonly runtimeRoot: string;
  private readonly parentOrigin?: string;
  private readonly mcpPort: number;
  private readonly startTimeoutMs: number;
  private projectPath: string | null = null;
  private runtimePath: string | null = null;
  private child: ChildProcess | null = null;
  private baseUrl: string | null = null;
  private token: string | null = null;
  private readonly sessions = new Map<string, string>();
  private mcp: InstrMCPAdapter | null = null;
  private controlBinding: { kernelId: string; snapshotId: string; nonce: string } | null = null;
  private readonly simulatedProviders = new Map<string, SimulatedStationProviderService>();
  private runtimeDependencies: string[] | null = null;

  constructor(options: LocalRuntimeDriverOptions = {}) {
    this.pythonPath = options.pythonPath
      ?? process.env.QDEVBOT_DESKTOP_PYTHON
      ?? join(homedir(), "anaconda3", "envs", "instrMCPdev", "bin", "python");
    this.runtimeRoot = options.runtimeRoot ?? join(homedir(), ".qdevbot", "runtime", "desktop");
    this.parentOrigin = normalizeParentOrigin(options.parentOrigin);
    this.mcpPort = options.mcpPort ?? LOCAL_MCP_PORT;
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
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

  private getExactRuntimeDependencies(): string[] {
    if (this.runtimeDependencies) return [...this.runtimeDependencies];
    if (!existsSync(this.pythonPath)) throw new Error(`Managed Desktop Python is missing: ${this.pythonPath}`);
    const script = [
      "import importlib.metadata as metadata, json",
      "names = ['instrmcp', 'jupyterlab', 'qcodes']",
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
    writeKernelSpec(kernelsRoot, "qdevbot-analysis", this.pythonPath, "analysis");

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
    const child = spawn(this.pythonPath, ["-m", "jupyter", "lab", "--no-browser", `--config=${configPath}`], {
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
    await Promise.all([...this.simulatedProviders.values()].map((provider) => provider.stop()));
    this.simulatedProviders.clear();
  }

  async startKernel(
    projectPath: string,
    experimentId: string,
    mode: "control" | "analysis",
    stationSnapshotId?: string,
  ): Promise<{ kernelId: string }> {
    if (!this.runtimePath || !this.baseUrl || resolve(projectPath) !== this.projectPath) {
      throw new Error("The Project-scoped JupyterLab server is not ready.");
    }
    let kernelName = "qdevbot-analysis";
    if (mode === "control") {
      if (!stationSnapshotId) throw new Error("A control kernel requires a frozen Station snapshot.");
      if (!await portIsAvailable(this.mcpPort)) {
        throw new Error(`InstrMCP loopback port ${this.mcpPort} is already occupied; no foreign process was stopped.`);
      }
      const snapshot = parseSnapshot(projectPath, stationSnapshotId);
      const provider = await this.requireSimulatedProvider(snapshot);
      const providerEndpoint = await provider.start();
      const bindingNonce = randomBytes(16).toString("hex");
      kernelName = `qdevbot-control-${stationSnapshotId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}`;
      writeKernelSpec(
        join(this.runtimePath, "jupyter-path"),
        kernelName,
        this.pythonPath,
        "control",
        snapshot,
        bindingNonce,
        {
          QDEVBOT_SIMULATOR_URL: providerEndpoint.url,
          QDEVBOT_SIMULATOR_TOKEN: providerEndpoint.token,
        },
      );
      this.controlBinding = { kernelId: "pending", snapshotId: stationSnapshotId, nonce: bindingNonce };
    }
    const path = experimentNotebook(projectPath, experimentId);
    const response = await this.jupyterFetch<JupyterSessionResponse>("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, name: basename(path), type: "notebook", kernel: { name: kernelName } }),
    });
    this.sessions.set(response.kernel.id, response.id);
    if (mode === "control" && this.controlBinding) this.controlBinding.kernelId = response.kernel.id;
    return { kernelId: response.kernel.id };
  }

  async stopKernel(kernelId: string): Promise<void> {
    const sessionId = this.sessions.get(kernelId);
    if (sessionId) {
      await this.jupyterFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
      this.sessions.delete(kernelId);
      if (this.controlBinding?.kernelId === kernelId) this.controlBinding = null;
      return;
    }
    await this.jupyterFetch(`/api/kernels/${encodeURIComponent(kernelId)}`, { method: "DELETE" });
  }

  async bindInstrMcp(_kernelId: string, _stationSnapshotId: string): Promise<DesktopMcpEndpoint> {
    const endpoint: DesktopMcpEndpoint = {
      url: `http://127.0.0.1:${this.mcpPort}/mcp`, transport: "http", local: true,
    };
    const deadline = Date.now() + this.startTimeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      const adapter = new InstrMCPAdapter({ url: endpoint.url });
      try {
        await adapter.connect();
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

  async checkStation(_stationSnapshotId: string): Promise<DesktopStationHealth> {
    const checkedAt = new Date().toISOString();
    if (!this.mcp) return {
      checkedAt, endpointStatus: "unreachable", instruments: [],
      failures: ["InstrMCP is not bound to the control kernel."], safetyLock: false,
    };
    try {
      const server = unwrapMCPResult(await this.mcp.callUnfiltered("notebook_server_status", { detailed: true }));
      const kernel = unwrapMCPResult(await this.mcp.callUnfiltered("notebook_kernel_status", { detailed: true }));
      const binding = unwrapMCPResult(await this.mcp.callUnfiltered("notebook_read_variable", {
        name: "qdevbot_binding",
        detailed: true,
      }));
      const serverRecord = server && typeof server === "object" ? server as Record<string, unknown> : {};
      const kernelRecord = kernel && typeof kernel === "object" ? kernel as Record<string, unknown> : {};
      const bindingRecord = binding && typeof binding === "object" ? binding as Record<string, unknown> : {};
      const expectedBinding = this.controlBinding
        ? `${this.controlBinding.snapshotId}:${this.controlBinding.nonce}`
        : null;
      const readinessFailures: string[] = [];
      if (serverRecord.status !== "running" || serverRecord.mode !== "unsafe") {
        readinessFailures.push("InstrMCP server is not running in consent-enforcing unsafe mode.");
      }
      if (!Array.isArray(serverRecord.enabled_options) || !serverRecord.enabled_options.includes("measureit")) {
        readinessFailures.push("InstrMCP MeasureIt option is not enabled.");
      }
      if (kernelRecord.state !== "idle") readinessFailures.push("Control kernel is not idle at the health gate.");
      if (!expectedBinding || typeof bindingRecord.repr !== "string" || !bindingRecord.repr.includes(expectedBinding)) {
        readinessFailures.push("Control kernel Station binding attestation does not match the frozen snapshot.");
      }
      if (!this.projectPath) throw new Error("Project runtime is not bound.");
      const snapshot = parseSnapshot(this.projectPath, _stationSnapshotId);
      const descriptor = JSON.parse(readFileSync(snapshot.controlDescriptorPath, "utf8")) as DesktopStationControlDescriptorV1;
      const result = unwrapMCPResult(await this.mcp.callUnfiltered("qcodes_instrument_info", {
        name: "*", with_values: true, detailed: false,
      }));
      const records = result && typeof result === "object" && Array.isArray((result as { instruments?: unknown }).instruments)
        ? (result as { instruments: Array<Record<string, unknown>> }).instruments : [];
      const error = result && typeof result === "object" && typeof (result as { error?: unknown }).error === "string"
        ? (result as { error: string }).error : undefined;
      const declaredReadbacks = descriptor.health.readbacks.map((readback) => ({ ...readback, fresh: true }));
      const readbackResult = unwrapMCPResult(await this.mcp.callUnfiltered("qcodes_get_parameter_values", {
        queries: JSON.stringify(declaredReadbacks),
        detailed: true,
      }));
      const readbacks = Array.isArray(readbackResult)
        ? readbackResult as Array<Record<string, unknown>>
        : [readbackResult as Record<string, unknown>];
      const readbackFailures = readbacks.flatMap((readback) => typeof readback?.error === "string"
        ? [`${String((readback.query as Record<string, unknown> | undefined)?.instrument ?? readback.instrument)}.${String((readback.query as Record<string, unknown> | undefined)?.parameter ?? readback.parameter)}: ${readback.error}`]
        : []);
      const readingsByInstrument = new Map(normalizeLiveReadbacks(readbacks).map((entry) => [entry.instrumentId, entry.values]));
      return {
        checkedAt,
        endpointStatus: "reachable",
        instruments: records.map((record, index) => ({
          id: typeof record.name === "string" ? record.name : `instrument-${index + 1}`,
          name: typeof record.name === "string" ? record.name : `Instrument ${index + 1}`,
          status: "healthy" as const,
          readings: readingsByInstrument.get(typeof record.name === "string" ? record.name : ""),
        })),
        failures: [
          ...readinessFailures,
          ...readbackFailures,
          ...(error ? [error] : records.length === 0 ? ["Station exposes no instruments."] : []),
        ],
        safetyLock: false,
      };
    } catch (error) {
      return {
        checkedAt, endpointStatus: "unreachable", instruments: [],
        failures: [error instanceof Error ? error.message : String(error)], safetyLock: false,
      };
    }
  }

  async readLiveObservability(stationSnapshotId: string): Promise<DesktopLiveObservabilitySnapshot> {
    if (!this.mcp) throw new Error("InstrMCP is not bound to the control kernel.");
    if (!this.projectPath) throw new Error("Project runtime is not bound.");
    const snapshot = parseSnapshot(this.projectPath, stationSnapshotId);
    const descriptor = JSON.parse(readFileSync(snapshot.controlDescriptorPath, "utf8")) as DesktopStationControlDescriptorV1;
    const declaredReadbacks = descriptor.health.readbacks.map((readback) => ({ ...readback, fresh: true }));
    const readbackResult = unwrapMCPResult(await this.mcp.callUnfiltered("qcodes_get_parameter_values", {
      queries: JSON.stringify(declaredReadbacks),
      detailed: true,
    }));
    if (readbackResult && typeof readbackResult === "object" && !Array.isArray(readbackResult)
      && typeof (readbackResult as { error?: unknown }).error === "string") {
      throw new Error(`Live Station readback failed: ${(readbackResult as { error: string }).error}`);
    }
    const readbackEntries = Array.isArray(readbackResult) ? readbackResult : [readbackResult];
    if (readbackEntries.some((entry) => entry && typeof entry === "object" && typeof (entry as { error?: unknown }).error === "string")) {
      throw new Error("One or more declared live Station readbacks failed.");
    }
    const readings = normalizeLiveReadbacks(readbackResult);
    if (declaredReadbacks.length > 0 && readings.length === 0) {
      throw new Error("Live Station readback returned no usable declared values.");
    }
    const measureItResult = unwrapMCPResult(await this.mcp.callUnfiltered("measureit_get_status", { detailed: true }));
    if (measureItResult && typeof measureItResult === "object" && !Array.isArray(measureItResult)
      && typeof (measureItResult as { error?: unknown }).error === "string") {
      throw new Error(`MeasureIt status failed: ${(measureItResult as { error: string }).error}`);
    }
    return {
      checkedAt: new Date().toISOString(),
      readings,
      measurements: normalizeMeasureItStatus(measureItResult),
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
    return this.requireSimulatedProvider(parseSnapshot(this.projectPath, stationSnapshotId));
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
    const statePath = join(this.projectPath, ".qdevbot", "runtime", "simulators", `${snapshot.snapshotId}.json`);
    const provider = new SimulatedStationProviderService(statePath);
    this.simulatedProviders.set(snapshot.snapshotId, provider);
    return provider;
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
