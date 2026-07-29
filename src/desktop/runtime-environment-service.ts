import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type DesktopEnvironmentKind = "managed" | "conda" | "venv";

export interface DesktopRuntimeEnvironment {
  kind: DesktopEnvironmentKind;
  path: string;
  pythonPath: string;
  selected: boolean;
  status: "ready" | "missing" | "incompatible";
  versions: Record<string, string>;
  issues: string[];
}

interface EnvironmentSelectionFile {
  schemaVersion: 1;
  selected: { kind: DesktopEnvironmentKind; path: string };
}

interface RuntimeProbeResult {
  pythonVersion: string;
  packages: Record<string, string | null>;
}

export interface DesktopRuntimeEnvironmentServiceOptions {
  configDirectory?: string;
  managedEnvironmentPath?: string;
  condaExecutable?: string;
  processEnvironment?: NodeJS.ProcessEnv;
  probeRunner?: (pythonPath: string) => RuntimeProbeResult;
  condaEnvironmentRunner?: () => string[];
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

function pythonForEnvironment(path: string): string {
  return join(path, "bin", "python");
}

function versionAtLeast(version: string | undefined, major: number, minor: number): boolean {
  if (!version) return false;
  const match = /^(\d+)\.(\d+)/.exec(version);
  return Boolean(match) && (Number(match![1]) > major || Number(match![1]) === major && Number(match![2]) >= minor);
}

/** Discovers, probes, and persists Desktop Python selection without importing user drivers. */
export class DesktopRuntimeEnvironmentService {
  readonly selectionPath: string;
  readonly managedEnvironmentPath: string;
  private readonly processEnvironment: NodeJS.ProcessEnv;
  private readonly probeRunner: (pythonPath: string) => RuntimeProbeResult;
  private readonly condaEnvironmentRunner: () => string[];

  constructor(options: DesktopRuntimeEnvironmentServiceOptions = {}) {
    const configDirectory = options.configDirectory ?? join(homedir(), ".qdevbot", "config");
    this.selectionPath = join(configDirectory, "desktop-runtime.json");
    this.managedEnvironmentPath = resolve(
      options.managedEnvironmentPath ?? join(homedir(), ".qdevbot", "runtime", "managed"),
    );
    this.processEnvironment = options.processEnvironment ?? process.env;
    this.probeRunner = options.probeRunner ?? ((pythonPath) => this.runProbe(pythonPath));
    this.condaEnvironmentRunner = options.condaEnvironmentRunner ?? (() => this.discoverCondaEnvironments(
      options.condaExecutable ?? this.processEnvironment.CONDA_EXE ?? "conda",
    ));
  }

  list(): DesktopRuntimeEnvironment[] {
    const selected = this.readSelection();
    const candidates = new Map<string, DesktopEnvironmentKind>();
    candidates.set(this.managedEnvironmentPath, "managed");
    if (selected) candidates.set(resolve(selected.path), selected.kind);
    if (this.processEnvironment.CONDA_PREFIX) candidates.set(resolve(this.processEnvironment.CONDA_PREFIX), "conda");
    if (this.processEnvironment.VIRTUAL_ENV) candidates.set(resolve(this.processEnvironment.VIRTUAL_ENV), "venv");
    for (const path of this.condaEnvironmentRunner()) candidates.set(resolve(path), "conda");
    return [...candidates.entries()]
      .map(([path, kind]) => this.probe(kind, path, selected?.path === path))
      .sort((left, right) => Number(right.selected) - Number(left.selected)
        || Number(right.status === "ready") - Number(left.status === "ready")
        || left.path.localeCompare(right.path));
  }

  probe(kind: DesktopEnvironmentKind, environmentPath: string, selected = false): DesktopRuntimeEnvironment {
    if (!isAbsolute(environmentPath)) throw new Error("Runtime environment path must be absolute.");
    const path = resolve(environmentPath);
    const pythonPath = pythonForEnvironment(path);
    if (!existsSync(pythonPath) || !statSync(pythonPath).isFile()) {
      return { kind, path, pythonPath, selected, status: "missing", versions: {}, issues: ["Python executable is missing."] };
    }
    try {
      const result = this.probeRunner(pythonPath);
      const versions: Record<string, string> = { python: result.pythonVersion };
      const issues: string[] = [];
      for (const packageName of ["ipykernel", "instrmcp", "jupyterlab", "qcodes"]) {
        const version = result.packages[packageName];
        if (version) versions[packageName] = version;
        else issues.push(`${packageName} is not installed.`);
      }
      if (!versionAtLeast(result.pythonVersion, 3, 11)) issues.push("Python 3.11 or newer is required.");
      if (result.packages.jupyterlab && !versionAtLeast(result.packages.jupyterlab, 4, 2)) {
        issues.push("JupyterLab 4.2 or newer is required.");
      }
      return {
        kind,
        path,
        pythonPath,
        selected,
        status: issues.length === 0 ? "ready" : "incompatible",
        versions,
        issues,
      };
    } catch (error) {
      return {
        kind,
        path,
        pythonPath,
        selected,
        status: "incompatible",
        versions: {},
        issues: [`Runtime probe failed: ${error instanceof Error ? error.message : String(error)}`],
      };
    }
  }

  select(kind: DesktopEnvironmentKind, environmentPath: string): DesktopRuntimeEnvironment {
    const result = this.probe(kind, environmentPath, true);
    if (result.status !== "ready") {
      throw new Error(`Runtime environment is not ready: ${result.issues.join(" ")}`);
    }
    writeJsonAtomic(this.selectionPath, {
      schemaVersion: 1,
      selected: { kind, path: result.path },
    } satisfies EnvironmentSelectionFile);
    return result;
  }

  getSelected(): DesktopRuntimeEnvironment {
    const selection = this.readSelection();
    if (selection) return this.probe(selection.kind, selection.path, true);
    const ready = this.list().find((environment) => environment.status === "ready");
    return ready ?? this.probe("managed", this.managedEnvironmentPath, true);
  }

  getSelectedPythonPath(): string {
    const selected = this.getSelected();
    if (selected.status !== "ready") {
      throw new Error(`No compatible Desktop Python runtime is selected: ${selected.issues.join(" ")}`);
    }
    return selected.pythonPath;
  }

  private readSelection(): EnvironmentSelectionFile["selected"] | null {
    if (!existsSync(this.selectionPath)) return null;
    const parsed = JSON.parse(readFileSync(this.selectionPath, "utf8")) as Partial<EnvironmentSelectionFile>;
    if (
      parsed.schemaVersion !== 1
      || !parsed.selected
      || !["managed", "conda", "venv"].includes(parsed.selected.kind)
      || typeof parsed.selected.path !== "string"
      || !isAbsolute(parsed.selected.path)
    ) {
      throw new Error("Desktop runtime selection is invalid.");
    }
    return { kind: parsed.selected.kind, path: resolve(parsed.selected.path) };
  }

  private runProbe(pythonPath: string): RuntimeProbeResult {
    const script = [
      "import importlib.metadata as metadata, json, platform",
      "names = ['ipykernel', 'instrmcp', 'jupyterlab', 'qcodes']",
      "packages = {}",
      "for name in names:",
      "    try: packages[name] = metadata.version(name)",
      "    except metadata.PackageNotFoundError: packages[name] = None",
      "print(json.dumps({'pythonVersion': platform.python_version(), 'packages': packages}))",
    ].join("\n");
    const output = execFileSync(pythonPath, ["-I", "-c", script], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        HOME: this.processEnvironment.HOME,
        PATH: `${dirname(pythonPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
        PYTHONNOUSERSITE: "1",
      },
    });
    return JSON.parse(output.trim()) as RuntimeProbeResult;
  }

  private discoverCondaEnvironments(condaExecutable: string): string[] {
    try {
      const output = execFileSync(condaExecutable, ["env", "list", "--json"], {
        encoding: "utf8",
        timeout: 5_000,
        env: { HOME: this.processEnvironment.HOME, PATH: this.processEnvironment.PATH },
      });
      const parsed = JSON.parse(output) as { envs?: unknown };
      return Array.isArray(parsed.envs) ? parsed.envs.flatMap((path) => typeof path === "string" ? [path] : []) : [];
    } catch {
      return [];
    }
  }
}
