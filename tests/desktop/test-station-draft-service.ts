import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { DesktopStationControlDescriptorV1 } from "../../src/desktop/contract.js";
import { DesktopStationDraftService, validateControlDescriptor, type DesktopStationReferencePolicy } from "../../src/desktop/station-draft-service.js";
import { pythonForEnvironment } from "../../src/desktop/runtime-environment-service.js";
import { writeFakeInterpreter } from "./fake-interpreter.js";
import { suitePython } from "./suite-python.js";
import {
  DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
  DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
} from "../../src/desktop/declarative-station-safety.js";
import {
  BUNDLED_INSTRMCP_REF,
  BUNDLED_INSTRMCP_REVISION,
  BUNDLED_INSTRMCP_STATION_SHA256,
  BUNDLED_INSTRMCP_STATION_YAML,
} from "../../src/desktop/instrmcp-station-reference.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(repositoryPath: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repositoryPath, ...args], { encoding: "utf8" }).trim();
}

function comparablePath(path: string): string {
  const normalized = path.replace(/^\/private(?=\/var\/)/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function comparableRealPath(path: string): string {
  return comparablePath(realpathSync.native(path));
}

function createReferenceRepository(): {
  repositoryPath: string;
  policy: DesktopStationReferencePolicy;
} {
  const repositoryPath = mkdtempSync(join(tmpdir(), "qdevbot-instrmcp-reference-"));
  roots.push(repositoryPath);
  mkdirSync(join(repositoryPath, "config"), { recursive: true });
  writeFileSync(join(repositoryPath, "config", "station.yaml"), BUNDLED_INSTRMCP_STATION_YAML, "utf8");
  execFileSync("git", ["init", "-q", repositoryPath]);
  git(repositoryPath, "config", "user.name", "QDevBot Test");
  git(repositoryPath, "config", "user.email", "qdevbot@example.invalid");
  git(repositoryPath, "add", "config/station.yaml");
  git(repositoryPath, "commit", "-q", "-m", "audited station reference");
  const revision = git(repositoryPath, "rev-parse", "HEAD");
  git(repositoryPath, "update-ref", "refs/remotes/origin/main", revision);
  return {
    repositoryPath,
    policy: {
      repositoryRef: "origin/main",
      revision,
      stationExamplePath: "config/station.yaml",
      stationExampleHash: createHash("sha256").update(BUNDLED_INSTRMCP_STATION_YAML).digest("hex"),
      bundledYaml: BUNDLED_INSTRMCP_STATION_YAML,
    },
  };
}

const stationYaml = [
  "instruments:",
  "  source:",
  "    type: qcodes.instrument_drivers.mock_instruments.DummyInstrument",
  "    init:",
  "      gates: [voltage]",
  "",
].join("\n");

const descriptor: DesktopStationControlDescriptorV1 = {
  schemaVersion: "qdevbot.station-control/1",
  health: { readbacks: [{ instrument: "source", parameter: "voltage" }], identityQueries: [] },
  safetyProvider: {
    providerId: "test.reviewed-provider",
    providerRevision: "b".repeat(64),
    abortSummary: "Abort the test source",
    finalizationSummary: "Return the test source to its reviewed safe state",
    finalReadbacks: [{ instrument: "source", parameter: "voltage" }],
    preserveStateSupported: false,
  },
};

describe("DesktopStationDraftService", () => {
  it("validates a bounded built-in safety plan and rejects plan/provider mismatch", () => {
    const builtIn: DesktopStationControlDescriptorV1 = {
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [{ instrument: "source", parameter: "voltage" }], identityQueries: [] },
      safetyProvider: {
        providerId: DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
        providerRevision: DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
        abortSummary: "Return voltage to zero.",
        finalizationSummary: "Set and verify voltage zero.",
        finalReadbacks: [{ instrument: "source", parameter: "voltage" }],
        preserveStateSupported: false,
        safetyPlan: {
          schemaVersion: "qdevbot.declarative-safety-plan/1",
          actions: [{ instrument: "source", parameter: "voltage", safeValue: 0, tolerance: 1e-9 }],
        },
      },
    };
    expect(validateControlDescriptor(builtIn, new Set(["source"]))).toEqual({ descriptor: builtIn, issues: [] });
    const external = structuredClone(builtIn);
    external.safetyProvider.providerId = "lab.external";
    external.safetyProvider.providerRevision = "c".repeat(64);
    expect(validateControlDescriptor(external, new Set(["source"])).issues.map((issue) => issue.code))
      .toContain("CONTROL_SAFETY_PLAN_PROVIDER");
  });
  it("runs every QCoDeS/ruamel worker with isolated flags, cwd, HOME, and environment", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-station-python-worker-test-"));
    roots.push(root);
    const logPath = join(root, "worker-log.jsonl");
    const pythonPath = writeFakeInterpreter(root, "fake-python", [
      "const fs = require('node:fs');",
      `const logPath = ${JSON.stringify(logPath)};`,
      "fs.appendFileSync(logPath, JSON.stringify({ args: args.slice(0, 4), cwd: fs.realpathSync.native(process.cwd()), home: fs.realpathSync.native(process.env.HOME), pythonPath: process.env.PYTHONPATH ?? null }) + '\\n');",
      "const code = args[4] ?? '';",
      "if (code.includes('from ruamel.yaml')) {",
      "  const source = fs.readFileSync(args.at(-2), 'utf8').split('\\n').filter((line) => !line.includes('initial_value:')).join('\\n');",
      "  process.stdout.write(source);",
      "} else if (code.includes(\"out = {'instruments'\")) {",
      "  process.stdout.write(JSON.stringify({ instruments: [{ name: 'source', driverType: 'lab.Source' }], errors: [], qcodesVersion: '0.56.0', qcodesSchemaPath: '/isolated/schema.json', qcodesSchemaHash: '0'.repeat(64), pythonExecutableRealPath: fs.realpathSync(process.execPath), pythonExecutableSha256: '1'.repeat(64) }));",
      "} else {",
      "  process.stdout.write(JSON.stringify({ qcodesVersion: '0.56.0', qcodesSchemaPath: '/isolated/schema.json', qcodesSchemaHash: '0'.repeat(64) }));",
      "}",
      "",
    ].join("\n"));
    const service = new DesktopStationDraftService(pythonPath, join(root, "missing-instrmcp"));
    const priorPythonPath = process.env.PYTHONPATH;
    process.env.PYTHONPATH = join(root, "untrusted-pythonpath");
    try {
      await service.validate({ name: "Worker flags", stationYaml });
      await service.validate({ name: "Empty Station", stationYaml: "" });
      await service.catalog();
    } finally {
      if (priorPythonPath === undefined) delete process.env.PYTHONPATH;
      else process.env.PYTHONPATH = priorPythonPath;
    }

    const records = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as {
      args: string[]; cwd: string; home: string; pythonPath: string | null;
    });
    expect(records).toHaveLength(4);
    for (const record of records) {
      expect(record.args).toEqual(["-I", "-S", "-B", "-c"]);
      expect(isAbsolute(record.cwd)).toBe(true);
      expect(record.cwd).toMatch(/qdevbot-station-(?:schema|sanitize|source-info)-/);
      expect(comparablePath(record.home)).toBe(comparablePath(join(record.cwd, "home")));
      expect(record.pythonPath).toBeNull();
    }
  });

  it("uses an isolated venv's own packages without executing its .pth startup hooks", async () => {
    const selectedPython = suitePython();
    const root = mkdtempSync(join(tmpdir(), "qdevbot-station-pth-test-"));
    roots.push(root);
    const venvPath = join(root, "venv");
    execFileSync(selectedPython, ["-m", "venv", "--without-pip", venvPath]);
    const pythonPath = pythonForEnvironment(venvPath, "venv");
    const sitePackages = execFileSync(pythonPath, ["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], { encoding: "utf8" }).trim();
    const markerPath = join(root, "pth-executed.txt");
    const schemaPath = join(sitePackages, "qcodes", "station-template.schema.json");
    mkdirSync(join(sitePackages, "qcodes"), { recursive: true });
    writeFileSync(join(sitePackages, "qcodes", "__init__.py"), "__version__ = 'venv-local-test'\n", "utf8");
    writeFileSync(join(sitePackages, "qcodes", "station.py"), [
      "from pathlib import Path",
      "SCHEMA_TEMPLATE_PATH = Path(__file__).with_name('station-template.schema.json')",
      "",
    ].join("\n"), "utf8");
    writeFileSync(schemaPath, "{}\n", "utf8");
    writeFileSync(join(sitePackages, "qdevbot_startup_trap.pth"), [
      `import pathlib; pathlib.Path(${JSON.stringify(markerPath)}).write_text('executed')`,
      "",
    ].join("\n"), "utf8");

    const result = await new DesktopStationDraftService(pythonPath, join(root, "missing-instrmcp")).validate({ name: "No startup hooks", stationYaml: "" });

    expect(result).toMatchObject({
      importable: false,
      userDriverCodeExecuted: false,
      source: {
        qcodesVersion: "venv-local-test",
        qcodesSchemaHash: createHash("sha256").update("{}\n").digest("hex"),
      },
    });
    expect(comparableRealPath(result.source.qcodesSchemaPath)).toBe(comparableRealPath(schemaPath));
    expect(existsSync(markerPath)).toBe(false);
  });

  it("resolves the selected Desktop Python at validation time", async () => {
    const selectedPython = suitePython();
    let currentPython = join(homedir(), "missing-python");
    const service = new DesktopStationDraftService(
      () => currentPython,
      () => join(homedir(), "instrMCP"),
    );
    currentPython = selectedPython;

    const result = await service.validate({ name: "Selected runtime", stationYaml });

    expect(result).toMatchObject({ importable: true, source: { qcodesVersion: "0.56.0" } });
  });

  it("pins schema validation to an explicit fingerprinted Python despite selection drift", async () => {
    const selectedPython = suitePython();
    const executableRealPath = realpathSync(selectedPython);
    const executableSha256 = createHash("sha256").update(readFileSync(executableRealPath)).digest("hex");
    const service = new DesktopStationDraftService(
      () => join(homedir(), "runtime-selected-after-fingerprint"),
      () => join(homedir(), "instrMCP"),
    );

    const result = await service.validate({ name: "Pinned runtime", stationYaml }, {
      pythonPath: selectedPython,
      executableRealPath,
      executableSha256,
    });

    expect(result).toMatchObject({
      importable: true,
      source: { qcodesVersion: "0.56.0", pythonExecutableRealPath: executableRealPath, pythonExecutableSha256: executableSha256 },
    });

    const mismatch = await service.validate({ name: "Mismatched runtime", stationYaml }, {
      pythonPath: selectedPython,
      executableRealPath,
      executableSha256: "0".repeat(64),
    });
    expect(mismatch).toMatchObject({ importable: false, source: { qcodesVersion: "unavailable" } });
    expect(mismatch.issues).toContainEqual(expect.objectContaining({ code: "QCODES_SCHEMA_PROCESS" }));
  });

  const condaPython = process.env.QDEVBOT_TEST_CONDA_PYTHON;
  const pinnedMacRuntimes = process.platform === "darwin" ? [
    { name: "selected Python venv", python: suitePython(), venv: true, conda: false },
    ...(condaPython ? [
      { name: "configured Conda (QDEVBOT_TEST_CONDA_PYTHON)", python: condaPython, venv: false, conda: true },
      { name: "configured Conda venv (QDEVBOT_TEST_CONDA_PYTHON)", python: condaPython, venv: true, conda: true },
    ] : []),
  ] : [];

  it.each(pinnedMacRuntimes)("pins schema validation to $name without changing its prefix", async (runtime) => {
    if (runtime.conda) expect(existsSync(join(dirname(dirname(realpathSync(runtime.python))), "conda-meta"))).toBe(true);
    let pythonPath = runtime.python;
    if (runtime.venv) {
      const root = mkdtempSync(join(tmpdir(), "qdevbot-pinned-schema-venv-"));
      roots.push(root);
      const venvPath = join(root, "venv");
      const selectedRoot = dirname(dirname(runtime.python));
      if (existsSync(join(selectedRoot, "pyvenv.cfg"))) {
        // A nested venv cannot inherit packages installed only in its source venv.
        cpSync(selectedRoot, venvPath, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
      } else {
        execFileSync(runtime.python, ["-m", "venv", "--without-pip", "--system-site-packages", venvPath]);
      }
      pythonPath = pythonForEnvironment(venvPath, "venv");
    }
    const executableRealPath = realpathSync(pythonPath);
    const executableSha256 = createHash("sha256").update(readFileSync(executableRealPath)).digest("hex");
    const service = new DesktopStationDraftService(() => join(homedir(), "runtime-selected-after-fingerprint"));
    const result = await service.validate({ name: runtime.name, stationYaml }, {
      pythonPath, executableRealPath, executableSha256,
    });
    expect(result).toMatchObject({
      importable: true,
      userDriverCodeExecuted: false,
      source: { qcodesVersion: "0.56.0", pythonExecutableRealPath: executableRealPath, pythonExecutableSha256: executableSha256 },
    });
    const mismatch = await service.validate({ name: runtime.name, stationYaml }, {
      pythonPath, executableRealPath, executableSha256: "0".repeat(64),
    });
    expect(mismatch.importable).toBe(false);
    expect(mismatch.issues).toContainEqual(expect.objectContaining({ code: "QCODES_SCHEMA_PROCESS" }));
  });

  it("uses the audited instrMCP snapshot when the source checkout is unavailable", async () => {
    const selectedPython = suitePython();
    const service = new DesktopStationDraftService(
      selectedPython,
      join(homedir(), "missing-instrmcp-checkout"),
    );

    const catalog = await service.catalog();

    expect(catalog.source).toMatchObject({
      sourceKind: "bundled-fallback",
      repositoryPath: "bundled:instrMCP",
      repositoryRef: BUNDLED_INSTRMCP_REF,
      revision: BUNDLED_INSTRMCP_REVISION,
      stationExamplePath: "config/station.yaml",
      stationExampleHash: BUNDLED_INSTRMCP_STATION_SHA256,
      fallbackReason: expect.stringMatching(/pinned local Git object/i),
      qcodesVersion: "0.56.0",
    });
    expect(catalog.canonicalExampleYaml).toContain("MockParabola");
    expect(catalog.canonicalExampleYaml).toContain("initial_value");
    expect(catalog.canonicalExampleYaml).toContain("monitor: true");
    expect(createHash("sha256").update(catalog.canonicalExampleYaml).digest("hex")).toBe(BUNDLED_INSTRMCP_STATION_SHA256);
    expect(catalog.safeStarterYaml).not.toContain("initial_value");
    expect(catalog.safeStarterYaml).not.toContain("monitor:");
    expect(catalog.safetyPolicy).toMatchObject({
      implicitInitialValuesAllowed: false,
      implicitMonitoringAllowed: false,
      explanation: expect.stringMatching(/background reads/i),
    });
  });

  it("uses pinned Git-object bytes despite an ahead HEAD and dirty station worktree", async () => {
    const { repositoryPath, policy } = createReferenceRepository();
    writeFileSync(join(repositoryPath, "README.md"), "ahead\n", "utf8");
    git(repositoryPath, "add", "README.md");
    git(repositoryPath, "commit", "-q", "-m", "ahead work");
    writeFileSync(join(repositoryPath, "config", "station.yaml"), "instruments: {}\n# dirty and untrusted\n", "utf8");
    const catalog = await new DesktopStationDraftService(undefined, repositoryPath, undefined, policy).catalog();

    expect(git(repositoryPath, "rev-parse", "HEAD")).not.toBe(policy.revision);
    expect(git(repositoryPath, "status", "--short")).toContain("config/station.yaml");
    expect(catalog.source).toMatchObject({
      sourceKind: "pinned-git-ref",
      repositoryPath,
      repositoryRef: policy.repositoryRef,
      revision: policy.revision,
      stationExamplePath: "config/station.yaml",
      stationExampleHash: policy.stationExampleHash,
    });
    expect(catalog.source).not.toHaveProperty("fallbackReason");
    expect(catalog.canonicalExampleYaml).toBe(BUNDLED_INSTRMCP_STATION_YAML);
    expect(catalog.source.qcodesVersion).toBe("0.56.0");
    expect(catalog.source.qcodesSchemaHash).toMatch(/^[a-f0-9]{64}$/);
    expect(catalog.canonicalExampleYaml).toContain("initial_value");
    expect(catalog.safeStarterYaml).not.toContain("initial_value");
    expect(catalog.verifiedExampleDrivers).toContainEqual({
      instrumentName: "mock_parabola",
      type: "qcodes.instrument_drivers.mock_instruments.MockParabola",
    });
  });

  it("falls back when origin/main is stale or missing", async () => {
    const { repositoryPath, policy } = createReferenceRepository();
    writeFileSync(join(repositoryPath, "README.md"), "new remote revision\n", "utf8");
    git(repositoryPath, "add", "README.md");
    git(repositoryPath, "commit", "-q", "-m", "move remote ref");
    git(repositoryPath, "update-ref", "refs/remotes/origin/main", git(repositoryPath, "rev-parse", "HEAD"));

    const stale = await new DesktopStationDraftService(undefined, repositoryPath, undefined, policy).catalog();
    expect(stale.source.sourceKind).toBe("bundled-fallback");
    expect(stale.canonicalExampleYaml).toBe(policy.bundledYaml);

    git(repositoryPath, "update-ref", "-d", "refs/remotes/origin/main");
    const missing = await new DesktopStationDraftService(undefined, repositoryPath, undefined, policy).catalog();
    expect(missing.source.sourceKind).toBe("bundled-fallback");
  });

  it("falls back when a matching revision contains the wrong Station bytes", async () => {
    const { repositoryPath, policy } = createReferenceRepository();
    const bundledYaml = `${BUNDLED_INSTRMCP_STATION_YAML}\n# separately audited fallback\n`;
    const mismatchedPolicy = {
      ...policy,
      stationExampleHash: createHash("sha256").update(bundledYaml).digest("hex"),
      bundledYaml,
    };

    const catalog = await new DesktopStationDraftService(undefined, repositoryPath, undefined, mismatchedPolicy).catalog();
    expect(catalog.source.sourceKind).toBe("bundled-fallback");
    expect(catalog.canonicalExampleYaml).toBe(bundledYaml);
  });

  it("never imports a driver type named by an audited Station reference while building the catalog", async () => {
    const { repositoryPath, policy } = createReferenceRepository();
    const trapYaml = [
      "instruments:",
      "  trap:",
      "    type: this.Source",
      "",
    ].join("\n");
    writeFileSync(join(repositoryPath, "config", "station.yaml"), trapYaml, "utf8");
    git(repositoryPath, "add", "config/station.yaml");
    git(repositoryPath, "commit", "-q", "-m", "audited non-allowlisted driver name");
    const revision = git(repositoryPath, "rev-parse", "HEAD");
    git(repositoryPath, "update-ref", "refs/remotes/origin/main", revision);
    const catalog = await new DesktopStationDraftService(undefined, repositoryPath, undefined, {
      ...policy,
      revision,
      stationExampleHash: createHash("sha256").update(trapYaml).digest("hex"),
      bundledYaml: trapYaml,
    }).catalog();

    // Importing Python's `this` module writes the Zen of Python to stdout. A
    // successful catalog proves that the driver name was treated as data only.
    expect(catalog.canonicalExampleYaml).toBe(trapYaml);
    expect(catalog.verifiedExampleDrivers).toEqual([]);
  });

  it("imports valid Station YAML without a descriptor as explicitly incomplete and executes no user driver code", async () => {
    const result = await new DesktopStationDraftService().validate({ name: "Imported lab", stationYaml });

    expect(result).toMatchObject({
      importable: true,
      controlReady: false,
      controlReadiness: "missing-safety",
      userDriverCodeExecuted: false,
    });
    expect(result.validatedHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.instruments).toEqual([{
      name: "source",
      driverType: "qcodes.instrument_drivers.mock_instruments.DummyInstrument",
      driverImportStatus: "not-probed",
    }]);
  });

  it("uses parsed QCoDeS content to reject invalid roots and every initial_value form", async () => {
    const service = new DesktopStationDraftService();
    const invalidRoot = await service.validate({ name: "Bad root", stationYaml: "name: invalid\ninstruments: {}\n" });
    const flowInitialValue = await service.validate({
      name: "Hidden write",
      stationYaml: [
        "instruments:",
        "  source:",
        "    type: qcodes.instrument_drivers.mock_instruments.DummyInstrument",
        "    init: {gates: [voltage]}",
        "    parameters: {voltage: {initial_value: 0}}",
        "",
      ].join("\n"),
    });

    expect(invalidRoot.importable).toBe(false);
    expect(invalidRoot.issues.map((issue) => issue.code)).toContain("QCODES_SCHEMA");
    expect(flowInitialValue.importable).toBe(false);
    expect(flowInitialValue.issues).toContainEqual(expect.objectContaining({ code: "IMPLICIT_STARTUP_WRITE" }));
  });

  it("rejects arbitrary action DSL fields and never trusts a provider declaration as control-ready", async () => {
    const service = new DesktopStationDraftService(
      undefined,
      undefined,
      (providerId, revision) => providerId === descriptor.safetyProvider.providerId
        && revision === descriptor.safetyProvider.providerRevision,
    );
    const legacyDsl = await service.validate({
      name: "Legacy unsafe draft",
      stationYaml,
      controlDescriptorJson: JSON.stringify({
        ...descriptor,
        outOfBand: true,
        method: "reset",
      }),
    });
    const reviewedProvider = await service.validate({
      name: "Provider known, driver pending",
      stationYaml,
      controlDescriptorJson: JSON.stringify(descriptor),
    });

    expect(legacyDsl.importable).toBe(false);
    expect(legacyDsl.issues.filter((issue) => issue.code === "CONTROL_UNKNOWN_FIELD")).toHaveLength(2);
    expect(reviewedProvider).toMatchObject({
      importable: true,
      controlReady: false,
      controlReadiness: "driver-unverified",
      userDriverCodeExecuted: false,
    });
  });

  it("rejects bounded control descriptors containing credential material without echoing it", async () => {
    for (const secret of [
      "Bearer station-super-secret-token",
      "The password is station123",
      "Send Authorization header abc123",
      "session token: station123",
      "session=station123",
      "cookie: sid=station123",
      "SSH key: station123",
      "ssh: station123",
      "pass\u200bword: station123",
    ]) {
      const result = await new DesktopStationDraftService().validate({
        name: "Credential-free descriptor",
        stationYaml,
        controlDescriptorJson: JSON.stringify({
          ...descriptor,
          safetyProvider: { ...descriptor.safetyProvider, abortSummary: `Abort safely with ${secret}` },
        }),
      });

      expect(result.importable).toBe(false);
      expect(result.issues).toContainEqual(expect.objectContaining({
        code: secret.includes("\u200b") ? "CONTROL_TEXT_INVALID" : "CONTROL_CREDENTIAL_MATERIAL",
      }));
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  it("rejects a validation-to-save race", async () => {
    const service = new DesktopStationDraftService();
    const validation = await service.validate({ name: "Stable draft", stationYaml });

    expect(() => service.parseValidatedControlDescriptor({
      name: "Stable draft",
      stationYaml: `${stationYaml}# changed\n`,
      validatedHash: validation.validatedHash!,
      instrumentNames: ["source"],
    })).toThrow(/changed after validation/i);
  });
});
