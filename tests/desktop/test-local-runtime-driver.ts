import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  classifyReadingsAgainstBounds,
  captureFrozenStationExecutionPayload,
  declaredStationHealthQueries,
  LocalDesktopRuntimeDriver,
  matchesActiveCellFrontendSnapshot,
  normalizeQcodesParameterBounds,
} from "../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import type {
  DesktopIdentityQueryConsentReceipt,
  DesktopIdentityQueryConsentScope,
  DesktopStationControlDescriptorV1,
} from "../../src/desktop/contract.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import type { DesktopStationSnapshot } from "../../src/desktop/station-registry.js";
import {
  SIMULATED_STATION_DRIVER_FILENAME,
  SIMULATED_STATION_DRIVER_SOURCE,
  SIMULATED_STATION_PROFILE_YAML,
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
  simulatedStationControlDescriptor,
} from "../../src/desktop/simulated-station-provider.js";

const roots: string[] = [];

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function frozenSimulatorSnapshot(root: string): DesktopStationSnapshot {
  const profilePath = join(root, "station.yaml");
  const driverPath = join(root, SIMULATED_STATION_DRIVER_FILENAME);
  const descriptorPath = join(root, "control.json");
  const manifestPath = join(root, "snapshot.json");
  mkdirSync(root, { recursive: true });
  writeFileSync(profilePath, SIMULATED_STATION_PROFILE_YAML);
  writeFileSync(driverPath, SIMULATED_STATION_DRIVER_SOURCE);
  writeFileSync(descriptorPath, JSON.stringify(simulatedStationControlDescriptor()));
  return {
    snapshotId: "qdsnap_test",
    stationId: "qdst_test",
    profilePath,
    manifestPath,
    profileHash: sha256(SIMULATED_STATION_PROFILE_YAML),
    controlDescriptorPath: descriptorPath,
    controlDescriptorHash: sha256(JSON.stringify(simulatedStationControlDescriptor())),
    safetyProvider: {
      providerId: SIMULATED_STATION_PROVIDER_ID,
      providerRevision: SIMULATED_STATION_PROVIDER_REVISION,
    },
    driverSources: [{
      relativePath: SIMULATED_STATION_DRIVER_FILENAME,
      path: driverPath,
      sha256: sha256(SIMULATED_STATION_DRIVER_SOURCE),
    }],
    interpreter: "/managed/python",
    dependencies: ["qcodes==0.56.0"],
    endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    createdAt: "2026-07-29T00:00:00.000Z",
    executionTrustStatus: "bundled-pinned",
  };
}

function identityConsentRuntime(options: { prerequisitesReady?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-identity-consent-"));
  roots.push(root);
  const projectPath = join(root, "project");
  const snapshotId = "qdsnap_identity_consent";
  const store = DesktopProjectStore.create(projectPath, "Identity consent authority");
  const snapshotRoot = join(projectPath, ".qdevbot", "station-snapshots", snapshotId);
  const profilePath = join(snapshotRoot, "station.yaml");
  const descriptorPath = join(snapshotRoot, "station.control.json");
  const manifestPath = join(snapshotRoot, "snapshot.json");
  const descriptor: DesktopStationControlDescriptorV1 = {
    schemaVersion: "qdevbot.station-control/1",
    health: {
      readbacks: [{ instrument: "source", parameter: "voltage" }],
      identityQueries: [
        { instrument: "wrapper", parameter: "identity" },
        { instrument: "wrapper", parameter: "firmware" },
      ],
    },
    safetyProvider: simulatedStationControlDescriptor().safetyProvider,
  };
  const profile = "instruments: {}\n";
  mkdirSync(snapshotRoot, { recursive: true });
  writeFileSync(profilePath, profile);
  writeFileSync(descriptorPath, JSON.stringify(descriptor));
  const snapshot: DesktopStationSnapshot = {
    snapshotId,
    stationId: "qdst_identity_consent",
    profilePath,
    manifestPath,
    profileHash: sha256(profile),
    controlDescriptorPath: descriptorPath,
    controlDescriptorHash: sha256(JSON.stringify(descriptor)),
    safetyProvider: { providerId: "test.provider", providerRevision: "test-revision" },
    driverSources: [],
    interpreter: "/managed/python",
    dependencies: ["qcodes==0.56.0"],
    endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    createdAt: "2026-07-29T00:00:00.000Z",
    executionTrustStatus: "bundled-pinned",
    stationRevisionId: sha256("station-revision-7"),
    stationRevisionManifestSha256: sha256("station-revision-manifest-7"),
  };
  writeFileSync(manifestPath, JSON.stringify(snapshot));

  let attestedSnapshotId = snapshotId;
  const readbackBatches: Array<Array<{ instrument: string; parameter: string; fresh: true }>> = [];
  const mcp = {
    getToolNames: vi.fn(() => [
      "notebook_server_status",
      "notebook_kernel_status",
      "notebook_read_variable",
      "notebook_read_active_cell",
      "notebook_execute_code",
      "qcodes_instrument_info",
      "qcodes_get_parameter_info",
      "qcodes_get_parameter_values",
      "measureit_get_status",
    ]),
    callUnfiltered: vi.fn(async (toolName: string, input: Record<string, unknown>) => {
      if (toolName === "notebook_server_status") {
        return options.prerequisitesReady === false
          ? { status: "stopped", mode: "unsafe", dangerous: false, enabled_options: ["measureit"] }
          : { status: "running", mode: "unsafe", dangerous: false, enabled_options: ["measureit"] };
      }
      if (toolName === "notebook_kernel_status") return { state: "idle" };
      if (toolName === "notebook_read_variable" && input.name === "qdevbot_binding") {
        return { repr: `${attestedSnapshotId}:binding-nonce` };
      }
      if (toolName === "notebook_read_variable" && input.name === "qdevbot_instrmcp_frontend") {
        return {
          type: "dict",
          repr_truncated: false,
          repr: `{'schemaVersion': 1, 'connected': True, 'target': 'mcp:toolbar_control', 'connectionCount': 1, 'nonce': 'frontend-nonce', 'stationSnapshotId': '${attestedSnapshotId}'}`,
        };
      }
      if (toolName === "qcodes_instrument_info") {
        return { instruments: [{ name: "source", type: "Source" }, { name: "wrapper", type: "Wrapper" }] };
      }
      if (toolName === "qcodes_get_parameter_info") return {};
      if (toolName === "qcodes_get_parameter_values") {
        const queries = JSON.parse(String(input.queries)) as Array<{ instrument: string; parameter: string; fresh: true }>;
        readbackBatches.push(structuredClone(queries));
        return queries.map((query) => ({
          query,
          instrument: query.instrument,
          parameter: query.parameter,
          value: query.parameter === "identity"
            ? "ACME,WRAPPER,1"
            : query.parameter === "firmware" ? "FW-7" : 0.25,
          source: "live",
          stale: false,
        }));
      }
      if (toolName === "measureit_get_status") return { measurements: [] };
      throw new Error(`Unexpected MCP tool ${toolName}`);
    }),
  };
  const driver = new LocalDesktopRuntimeDriver({ projectPath });
  (driver as unknown as { mcp: typeof mcp }).mcp = mcp;
  mkdirSync(join(projectPath, "notebooks"), { recursive: true });
  writeFileSync(join(projectPath, "notebooks", "main.ipynb"), JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }));
  const experiment = store.createExperiment({
    name: "Active identity control",
    stationSnapshotId: snapshot.snapshotId,
  });
  const session = store.createSession({
    experimentId: experiment.experimentId,
    kernelMode: "control",
    model: "gpt-5.6-terra",
  });
  const scope: DesktopIdentityQueryConsentScope = {
    projectId: store.getProject().projectId,
    experimentId: experiment.experimentId,
    sessionId: session.sessionId,
    stationSnapshotId: snapshot.snapshotId,
  };
  const controlBinding = {
    kernelId: "control-kernel",
    snapshotId,
    identityQueryConsentScope: structuredClone(scope),
    nonce: "binding-nonce",
    frontendAttestationNonce: "frontend-nonce",
    startupStatusPath: join(root, "startup.json"),
    observabilityPath: join(root, "observability.json"),
    consentPath: join(root, "consent.json"),
    notebookPath: "notebooks/main.ipynb",
  };
  (driver as unknown as { controlBinding: Record<string, unknown> }).controlBinding = controlBinding;
  const rebindControlSnapshot = (nextSnapshotId: string): void => {
    attestedSnapshotId = nextSnapshotId;
    controlBinding.snapshotId = nextSnapshotId;
    controlBinding.identityQueryConsentScope.stationSnapshotId = nextSnapshotId;
    (driver as unknown as { controlBinding: Record<string, unknown> }).controlBinding = controlBinding;
  };
  const rebindControlScope = (nextScope: DesktopIdentityQueryConsentScope): void => {
    attestedSnapshotId = nextScope.stationSnapshotId;
    controlBinding.snapshotId = nextScope.stationSnapshotId;
    controlBinding.identityQueryConsentScope = structuredClone(nextScope);
    (driver as unknown as { controlBinding: Record<string, unknown> }).controlBinding = controlBinding;
  };
  return {
    descriptor,
    driver,
    experiment,
    mcp,
    projectPath,
    readbackBatches,
    rebindControlScope,
    rebindControlSnapshot,
    scope,
    session,
    snapshot,
    store,
  };
}

function pauseAfterOrdinaryHealthReadback(runtime: ReturnType<typeof identityConsentRuntime>): {
  reached: Promise<void>;
  release: () => void;
} {
  const originalCall = runtime.mcp.callUnfiltered.getMockImplementation();
  if (!originalCall) throw new Error("Identity-consent MCP test double has no implementation.");
  let markReached!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  let paused = false;

  runtime.mcp.callUnfiltered.mockImplementation(async (toolName, input) => {
    const result = await originalCall(toolName, input);
    if (!paused && toolName === "qcodes_get_parameter_values") {
      const queries = JSON.parse(String(input.queries)) as Array<{
        instrument: string;
        parameter: string;
        fresh: true;
      }>;
      if (
        queries.length === 1
        && queries[0]?.instrument === "source"
        && queries[0].parameter === "voltage"
        && queries[0].fresh === true
      ) {
        paused = true;
        markReached();
        await released;
      }
    }
    return result;
  });

  return { reached, release };
}

type StructuredMcpCall = [toolName: string, input: Record<string, unknown>];

function structuredMcpCallHistory(mcp: ReturnType<typeof identityConsentRuntime>["mcp"]): StructuredMcpCall[] {
  return mcp.callUnfiltered.mock.calls.map(([toolName, input]) => {
    const normalized = structuredClone(input);
    if (toolName === "qcodes_get_parameter_values") {
      normalized.queries = typeof input.queries === "string"
        ? JSON.parse(input.queries) as unknown
        : structuredClone(input.queries);
    }
    return [toolName, normalized];
  });
}

const readinessMetadataCalls = (): StructuredMcpCall[] => [
  ["notebook_server_status", { detailed: true }],
  ["notebook_kernel_status", { detailed: true }],
  ["notebook_read_variable", { name: "qdevbot_binding", detailed: true }],
  ["notebook_read_variable", { name: "qdevbot_instrmcp_frontend", detailed: true }],
  ["qcodes_instrument_info", { name: "*", with_values: false, detailed: false }],
  ["qcodes_get_parameter_info", { instrument: "source", parameter: "voltage", detailed: false }],
];

const readbackCall = (
  queries: Array<{ instrument: string; parameter: string; fresh: true }>,
): StructuredMcpCall => ["qcodes_get_parameter_values", { queries, detailed: true }];

const ordinaryHealthCalls = (): StructuredMcpCall[] => [
  ...readinessMetadataCalls(),
  readbackCall([{ instrument: "source", parameter: "voltage", fresh: true }]),
];

const consentedHealthCalls = (): StructuredMcpCall[] => [
  ...ordinaryHealthCalls(),
  readbackCall([
    { instrument: "wrapper", parameter: "identity", fresh: true },
    { instrument: "wrapper", parameter: "firmware", fresh: true },
  ]),
];

const identityScopeRejectionPattern = /(?:identity[- ]?query|identity consent).*(?:active|scope|authority|session|terminal|ambiguous)|(?:active|inactive|terminal|ambiguous).*(?:identity|consent|session|scope|authority)|(?:scope|authority|session).*(?:not active|does not match.*active|terminal|ambiguous)/i;
const projectMetadataRejectionPattern = /(?:project.*(?:metadata|not initialized|missing|invalid|corrupt)|(?:missing|invalid|corrupt).*project|identity.*project.*(?:scope|authority))/i;
const analysisScopeRejectionPattern = /(?:identity|consent).*(?:analysis|active control|control session|scope|authority)|analysis.*(?:identity|consent|control)/i;
const controlBindingRejectionPattern = /(?:identity|consent).*(?:control|runtime).*binding.*(?:project|experiment|session|scope|authority)|(?:project|experiment|session|scope|authority).*(?:does not match|mismatch|not bound).*binding/i;

function expectExactMcpHistory(
  mcp: ReturnType<typeof identityConsentRuntime>["mcp"],
  expected: StructuredMcpCall[],
): void {
  expect(structuredMcpCallHistory(mcp)).toEqual(expected);
}

function persistSnapshot(snapshot: DesktopStationSnapshot): void {
  writeFileSync(snapshot.manifestPath, JSON.stringify(snapshot));
}

function cloneSnapshot(snapshot: DesktopStationSnapshot, snapshotId: string): DesktopStationSnapshot {
  const root = join(snapshot.manifestPath, "..");
  const snapshotRoot = join(root, "..", snapshotId);
  mkdirSync(snapshotRoot, { recursive: true });
  const profilePath = join(snapshotRoot, "station.yaml");
  const controlDescriptorPath = join(snapshotRoot, "station.control.json");
  const manifestPath = join(snapshotRoot, "snapshot.json");
  writeFileSync(profilePath, readFileSync(snapshot.profilePath, "utf8"));
  writeFileSync(controlDescriptorPath, readFileSync(snapshot.controlDescriptorPath, "utf8"));
  const cloned: DesktopStationSnapshot = {
    ...structuredClone(snapshot),
    snapshotId,
    profilePath,
    controlDescriptorPath,
    manifestPath,
  };
  persistSnapshot(cloned);
  return cloned;
}

async function exchangeDescriptorAfterValidatedRead(
  snapshot: DesktopStationSnapshot,
  replacement: DesktopStationControlDescriptorV1,
  mode: "replace" | "symlink",
): Promise<{ finish: (allowEarlyRejection: boolean) => Promise<boolean> }> {
  const trustedDescriptor = readFileSync(snapshot.controlDescriptorPath);
  const replacementPath = join(dirname(snapshot.controlDescriptorPath), `station.control.${mode}.json`);
  const completionPath = `${replacementPath}.complete`;
  const exchangeScript = [
    "const fs = require('node:fs');",
    "const [path, trustedBase64, replacementPath, mode, completionPath] = process.argv.slice(1);",
    "const fd = fs.openSync(path, 'w');",
    "fs.writeSync(fd, Buffer.from(trustedBase64, 'base64'));",
    "fs.unlinkSync(path);",
    "if (mode === 'symlink') fs.symlinkSync(replacementPath, path);",
    "else fs.copyFileSync(replacementPath, path);",
    "fs.writeFileSync(completionPath, 'complete');",
    "fs.closeSync(fd);",
  ].join("\n");
  const childArguments = [
    snapshot.controlDescriptorPath,
    trustedDescriptor.toString("base64"),
    replacementPath,
    mode,
    completionPath,
  ];
  const terminateChildren = async (children: Array<ReturnType<typeof spawn>>): Promise<void> => {
    const exits = children.map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      return new Promise<void>((resolve) => {
        child.once("error", () => resolve());
        child.once("exit", () => resolve());
        child.once("close", () => resolve());
      });
    });
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Descriptor exchange setup cleanup timed out.")),
        2_000,
      );
      void Promise.all(exits).then(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
  };
  let watchdog: ReturnType<typeof spawn> | null = null;
  let writer: ReturnType<typeof spawn> | null = null;
  try {
    writeFileSync(replacementPath, JSON.stringify(replacement));
    watchdog = spawn(process.execPath, [
      "-e",
      [
        "const fs = require('node:fs');",
        "const [path, trustedBase64, replacementPath, mode, completionPath] = process.argv.slice(1);",
        "process.stdout.write('ready\\n');",
        "setTimeout(() => {",
        "  if (fs.existsSync(completionPath)) return;",
        "  try {",
        "    if (!fs.lstatSync(path).isFIFO()) return;",
        "    const fd = fs.openSync(path, 'w');",
        "    fs.writeSync(fd, Buffer.from(trustedBase64, 'base64'));",
        "    fs.unlinkSync(path);",
        "    if (mode === 'symlink') fs.symlinkSync(replacementPath, path);",
        "    else fs.copyFileSync(replacementPath, path);",
        "    fs.writeFileSync(completionPath, 'complete');",
        "    fs.closeSync(fd);",
        "  } catch {}",
        "}, 1_000);",
      ].join("\n"),
      ...childArguments,
    ], { stdio: ["ignore", "pipe", "ignore"] });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        watchdog?.kill("SIGKILL");
        reject(new Error("Descriptor exchange watchdog did not become ready."));
      }, 2_000);
      let ready = false;
      const failBeforeReady = (error: Error) => {
        if (ready) return;
        clearTimeout(timeout);
        reject(error);
      };
      watchdog!.once("error", (error) => failBeforeReady(error));
      watchdog!.once("exit", (code) => failBeforeReady(new Error(`Descriptor exchange watchdog exited ${code} before readiness.`)));
      watchdog!.stdout.on("data", (chunk) => {
        if (ready || !String(chunk).includes("ready")) return;
        ready = true;
        clearTimeout(timeout);
        resolve();
      });
    });
    rmSync(snapshot.controlDescriptorPath);
    execFileSync("mkfifo", [snapshot.controlDescriptorPath], { timeout: 2_000 });
    try {
      writer = spawn(process.execPath, ["-e", exchangeScript, ...childArguments], {
        stdio: ["ignore", "ignore", "ignore"],
      });
    } catch {
      // The already-ready watchdog remains responsible for unblocking the FIFO read.
    }
  } catch (setupError) {
    let cleanupError: unknown;
    try {
      await terminateChildren([watchdog, writer].filter((child): child is ReturnType<typeof spawn> => child !== null));
    } catch (error) {
      cleanupError = error;
    } finally {
      rmSync(snapshot.controlDescriptorPath, { force: true });
      rmSync(completionPath, { force: true });
      rmSync(replacementPath, { force: true });
      writeFileSync(snapshot.controlDescriptorPath, trustedDescriptor);
    }
    if (cleanupError) {
      throw new Error(
        `Descriptor exchange setup failed and cleanup did not complete: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        { cause: setupError },
      );
    }
    throw setupError;
  }
  const children = writer ? [writer, watchdog!] : [watchdog!];
  const exited = children.map((child) => {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      child.once("error", () => resolve());
      child.once("exit", () => resolve());
      child.once("close", () => resolve());
    });
  });
  return {
    finish: async (allowEarlyRejection: boolean): Promise<boolean> => {
      if (!allowEarlyRejection) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const settle = () => {
            if (settled) return;
            settled = true;
            clearInterval(markerPoll);
            clearTimeout(naturalCompletionTimeout);
            resolve();
          };
          const markerPoll = setInterval(() => {
            if (existsSync(completionPath)) settle();
          }, 5);
          const naturalCompletionTimeout = setTimeout(settle, 1_500);
          void Promise.all(exited).then(settle);
          if (existsSync(completionPath)) settle();
        });
      }
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      let completed = false;
      try {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("Descriptor exchange helper cleanup timed out.")),
            2_000,
          );
          void Promise.all(exited).then(() => {
            clearTimeout(timeout);
            resolve();
          });
        });
        completed = existsSync(completionPath);
      } finally {
        rmSync(snapshot.controlDescriptorPath, { force: true });
        rmSync(completionPath, { force: true });
        rmSync(replacementPath, { force: true });
      }
      if (!completed && !allowEarlyRejection) {
        throw new Error("Descriptor exchange did not complete and the runtime did not reject the non-regular descriptor first.");
      }
      return completed;
    },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("LocalDesktopRuntimeDriver validator projection", () => {
  it("requires a real active-cell snapshot before treating the consent frontend as ready", () => {
    expect(matchesActiveCellFrontendSnapshot({ cell_type: "code", cell_index: 0, cell_content: "" })).toBe(true);
    expect(matchesActiveCellFrontendSnapshot({ cell_type: "code", cell_index: 0, cell_content: null })).toBe(false);
    expect(matchesActiveCellFrontendSnapshot({ message: "No editing cell captured from frontend." })).toBe(false);
    expect(matchesActiveCellFrontendSnapshot(null)).toBe(false);
  });

  it("captures exact authenticated Station YAML and driver bytes for path-free kernel execution", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-execution-payload-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);

    expect(captureFrozenStationExecutionPayload(snapshot)).toEqual({
      stationYaml: SIMULATED_STATION_PROFILE_YAML,
      drivers: [{
        moduleName: "qdevbot_desktop_simulator",
        sourceSha256: sha256(SIMULATED_STATION_DRIVER_SOURCE),
        source: SIMULATED_STATION_DRIVER_SOURCE,
      }],
    });
  });

  it("fails closed when executable Station bytes change after snapshot validation", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-execution-drift-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);

    writeFileSync(snapshot.profilePath, `${SIMULATED_STATION_PROFILE_YAML}# replaced\n`);
    expect(() => captureFrozenStationExecutionPayload(snapshot)).toThrow(/no longer matches the frozen Station authority/);

    writeFileSync(snapshot.profilePath, SIMULATED_STATION_PROFILE_YAML);
    writeFileSync(snapshot.driverSources[0].path, `${SIMULATED_STATION_DRIVER_SOURCE}\n# replaced\n`);
    expect(() => captureFrozenStationExecutionPayload(snapshot)).toThrow(/no longer matches the frozen Station authority/);
  });

  it("refuses symlinked executable inputs even when their bytes match", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-execution-symlink-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);
    const target = join(root, "driver-target.py");
    writeFileSync(target, SIMULATED_STATION_DRIVER_SOURCE);
    rmSync(snapshot.driverSources[0].path);
    symlinkSync(target, snapshot.driverSources[0].path);

    expect(() => captureFrozenStationExecutionPayload(snapshot)).toThrow();
  });

  it("accepts only finite QCoDeS validator bounds and classifies fresh readbacks", () => {
    expect(normalizeQcodesParameterBounds({ vals: { type: "Numbers", min_value: -1, max_value: 1 } })).toEqual({ min: -1, max: 1 });
    expect(normalizeQcodesParameterBounds({ vals: { type: "Anything" } })).toBeNull();
    expect(normalizeQcodesParameterBounds({ vals: { min_value: Number.NaN, max_value: "1" } })).toBeNull();
    expect(classifyReadingsAgainstBounds({ dac1: 0.5 }, { "dac1.min": -1, "dac1.max": 1 })).toEqual({ status: "healthy" });
    expect(classifyReadingsAgainstBounds({ dac1: 1.5 }, { "dac1.min": -1, "dac1.max": 1 })).toEqual({
      status: "degraded",
      error: "Live value outside declared bounds: dac1=1.5 (expected -1…1).",
    });
  });

  it("keeps ordinary health readbacks separate from explicitly consented identity queries", () => {
    expect(declaredStationHealthQueries({
      schemaVersion: "qdevbot.station-control/1",
      health: {
        readbacks: [{ instrument: "source", parameter: "voltage" }],
        identityQueries: [{ instrument: "wrapper", parameter: "status" }],
      },
      safetyProvider: simulatedStationControlDescriptor().safetyProvider,
    })).toEqual([
      { instrument: "source", parameter: "voltage", fresh: true },
    ]);
  });

  it("performs only ordinary readbacks when the health gate has no consent receipt", async () => {
    const { driver, mcp, readbackBatches, scope } = identityConsentRuntime();

    const health = await driver.checkStation(scope);

    expect(readbackBatches).toEqual([[
      { instrument: "source", parameter: "voltage", fresh: true },
    ]]);
    expectExactMcpHistory(mcp, ordinaryHealthCalls());
    expect(health.failures).toEqual([]);
  });

  it("treats every present malformed receipt as invalid and performs zero identity I/O", async () => {
    for (const malformed of [null, false, true, "true", 1, {}, []]) {
      const { driver, mcp, scope } = identityConsentRuntime();

      const health = await driver.checkStation(scope, malformed as never);

      expectExactMcpHistory(mcp, ordinaryHealthCalls());
      expect(health.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
    }
  });

  it("accepts an unmodified cloned receipt and runs the exact identity set once after ready prerequisites", async () => {
    const { descriptor, driver, mcp, readbackBatches, scope, snapshot } = identityConsentRuntime();

    const receipt = driver.issueIdentityQueryConsentReceipt(scope);
    const health = await driver.checkStation(scope, structuredClone(receipt));

    expect(receipt).toMatchObject({
      authority: {
        ...scope,
        stationId: snapshot.stationId,
        profileHash: snapshot.profileHash,
        controlDescriptorHash: snapshot.controlDescriptorHash,
        stationRevisionId: snapshot.stationRevisionId,
        stationRevisionManifestSha256: snapshot.stationRevisionManifestSha256,
        identityQueries: descriptor.health.identityQueries,
      },
      recordMac: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(readbackBatches).toEqual([
      [{ instrument: "source", parameter: "voltage", fresh: true }],
      [
        { instrument: "wrapper", parameter: "identity", fresh: true },
        { instrument: "wrapper", parameter: "firmware", fresh: true },
      ],
    ]);
    expectExactMcpHistory(mcp, consentedHealthCalls());
    expect(health.failures).toEqual([]);
    expect(health.instruments.find((instrument) => instrument.id === "wrapper")?.readings)
      .toMatchObject({ identity: "ACME,WRAPPER,1", firmware: "FW-7" });
  });

  it("repeats a recovery-equivalent health gate with the same cloned receipt without identity duplication inside either gate", async () => {
    const { driver, mcp, scope } = identityConsentRuntime();
    const receipt = driver.issueIdentityQueryConsentReceipt(scope);

    const first = await driver.checkStation(scope, receipt);
    const second = await driver.checkStation(scope, structuredClone(receipt));

    expect(first.failures).toEqual([]);
    expect(second.failures).toEqual([]);
    expectExactMcpHistory(mcp, [...consentedHealthCalls(), ...consentedHealthCalls()]);
  });

  it("authenticates every receipt binding and fails closed without an identity query after tampering", async () => {
    const { driver, mcp, scope } = identityConsentRuntime();
    const receipt = driver.issueIdentityQueryConsentReceipt(scope);
    const mutations: Array<(tampered: DesktopIdentityQueryConsentReceipt) => void> = [
      (tampered) => { tampered.authority.projectId = "project-forged"; },
      (tampered) => { tampered.authority.experimentId = "experiment-forged"; },
      (tampered) => { tampered.authority.sessionId = "session-forged"; },
      (tampered) => { tampered.authority.stationId = "station-forged"; },
      (tampered) => { tampered.authority.stationSnapshotId = "snapshot-forged"; },
      (tampered) => { tampered.authority.profileHash = "a".repeat(64); },
      (tampered) => { tampered.authority.controlDescriptorHash = "b".repeat(64); },
      (tampered) => { tampered.authority.stationRevisionId = "c".repeat(64); },
      (tampered) => { tampered.authority.stationRevisionManifestSha256 = "d".repeat(64); },
      (tampered) => { tampered.authority.identityQueries = [{ instrument: "forged", parameter: "identity" }]; },
      (tampered) => { tampered.recordMac = `${tampered.recordMac[0] === "0" ? "1" : "0"}${tampered.recordMac.slice(1)}`; },
    ];

    for (const mutate of mutations) {
      mcp.callUnfiltered.mockClear();
      const tampered = structuredClone(receipt);
      mutate(tampered);

      const health = await driver.checkStation(scope, tampered);

      expectExactMcpHistory(mcp, ordinaryHealthCalls());
      expect(health.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
    }
  });

  it("rejects a receipt issued by a different runtime instance", async () => {
    const first = identityConsentRuntime();
    const second = identityConsentRuntime();
    const receipt = first.driver.issueIdentityQueryConsentReceipt(first.scope);

    const health = await second.driver.checkStation(second.scope, structuredClone(receipt));

    expectExactMcpHistory(second.mcp, ordinaryHealthCalls());
    expect(health.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
  });

  it("rejects same-runtime receipt replay outside the persisted active Project, Experiment, Session, or snapshot before I/O", async () => {
    const runtime = identityConsentRuntime();
    const receipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    const scopeReplays: DesktopIdentityQueryConsentScope[] = [
      { ...runtime.scope, projectId: "project-other" },
      { ...runtime.scope, experimentId: "experiment-other" },
      { ...runtime.scope, sessionId: "session-other" },
    ];

    for (const replayScope of scopeReplays) {
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      const health = await runtime.driver.checkStation(replayScope, structuredClone(receipt));
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(health.failures.join(" ")).toMatch(identityScopeRejectionPattern);
    }

    const secondSnapshot = cloneSnapshot(runtime.snapshot, "qdsnap_identity_consent_2");
    runtime.rebindControlSnapshot(secondSnapshot.snapshotId);
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);
    const snapshotReplay = await runtime.driver.checkStation({
      ...runtime.scope,
      stationSnapshotId: secondSnapshot.snapshotId,
    }, structuredClone(receipt));
    expect.soft(runtime.readbackBatches).toEqual([]);
    expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(snapshotReplay.failures.join(" ")).toMatch(identityScopeRejectionPattern);

    const otherStationSnapshot = cloneSnapshot(runtime.snapshot, "qdsnap_identity_consent_other_station");
    otherStationSnapshot.stationId = "qdst_identity_consent_other";
    persistSnapshot(otherStationSnapshot);
    runtime.rebindControlSnapshot(otherStationSnapshot.snapshotId);
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);
    const stationReplay = await runtime.driver.checkStation({
      ...runtime.scope,
      stationSnapshotId: otherStationSnapshot.snapshotId,
    }, structuredClone(receipt));
    expect.soft(runtime.readbackBatches).toEqual([]);
    expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(stationReplay.failures.join(" ")).toMatch(identityScopeRejectionPattern);
  });

  it("fails closed before I/O when authoritative Project metadata is missing or corrupt", async () => {
    const metadataMutations: Array<(metadataPath: string) => void> = [
      (metadataPath) => { rmSync(metadataPath); },
      (metadataPath) => { writeFileSync(metadataPath, "{not-valid-json"); },
    ];

    for (const mutateMetadata of metadataMutations) {
      const runtime = identityConsentRuntime();
      const validReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      mutateMetadata(join(runtime.projectPath, ".qdevbot", "project.json"));
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      let issueError: unknown;
      let wronglyIssuedReceipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        wronglyIssuedReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      } catch (error) {
        issueError = error;
      }

      const health = await runtime.driver.checkStation(
        runtime.scope,
        wronglyIssuedReceipt ?? structuredClone(validReceipt),
      );

      expect.soft(issueError instanceof Error ? issueError.message : "").toMatch(projectMetadataRejectionPattern);
      expect.soft(wronglyIssuedReceipt).toBeUndefined();
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(health.failures.join(" ")).toMatch(projectMetadataRejectionPattern);
    }
  });

  it("rejects an analysis Session identity scope without making the unique active control Session ambiguous", async () => {
    const runtime = identityConsentRuntime();
    const originalControlReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    const analysisSession = runtime.store.createSession({
      experimentId: runtime.experiment.experimentId,
      kernelMode: "analysis",
      model: "gpt-5.6-terra",
    });
    const analysisScope: DesktopIdentityQueryConsentScope = {
      ...runtime.scope,
      sessionId: analysisSession.sessionId,
    };
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);
    let analysisIssueError: unknown;
    let analysisReceipt: DesktopIdentityQueryConsentReceipt | undefined;
    try {
      analysisReceipt = runtime.driver.issueIdentityQueryConsentReceipt(analysisScope);
    } catch (error) {
      analysisIssueError = error;
    }

    const analysisHealth = await runtime.driver.checkStation(
      analysisScope,
      analysisReceipt ?? structuredClone(originalControlReceipt),
    );

    expect.soft(analysisIssueError instanceof Error ? analysisIssueError.message : "")
      .toMatch(analysisScopeRejectionPattern);
    expect.soft(analysisReceipt).toBeUndefined();
    expect.soft(runtime.readbackBatches).toEqual([]);
    expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(analysisHealth.failures.join(" ")).toMatch(analysisScopeRejectionPattern);

    let renewedControlIssueError: unknown;
    let renewedControlReceipt: DesktopIdentityQueryConsentReceipt | undefined;
    try {
      renewedControlReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    } catch (error) {
      renewedControlIssueError = error;
    }
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);
    const controlHealth = await runtime.driver.checkStation(runtime.scope, structuredClone(renewedControlReceipt));
    expect.soft(renewedControlIssueError).toBeUndefined();
    expect.soft(renewedControlReceipt?.authority).toMatchObject(runtime.scope);
    expect.soft(structuredMcpCallHistory(runtime.mcp)).toEqual(consentedHealthCalls());
    expect.soft(runtime.readbackBatches).toEqual([
      [{ instrument: "source", parameter: "voltage", fresh: true }],
      [
        { instrument: "wrapper", parameter: "identity", fresh: true },
        { instrument: "wrapper", parameter: "firmware", fresh: true },
      ],
    ]);
    expect.soft(controlHealth.failures).toEqual([]);
  });

  it("refuses identity consent for complete non-active persisted scopes and ambiguous competing control Sessions", async () => {
    const runtime = identityConsentRuntime();
    const activeReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    const unrelatedProjectStore = DesktopProjectStore.create(
      join(dirname(runtime.projectPath), "unrelated-project"),
      "Unrelated identity authority",
    );
    const unrelatedExperiment = unrelatedProjectStore.createExperiment({
      name: "Unrelated control",
      stationSnapshotId: runtime.snapshot.snapshotId,
    });
    const unrelatedSession = unrelatedProjectStore.createSession({
      experimentId: unrelatedExperiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
    });
    const inactiveExperiment = runtime.store.createExperiment({
      name: "Inactive experiment",
      stationSnapshotId: runtime.snapshot.snapshotId,
    });
    const inactiveExperimentSession = runtime.store.createSession({
      experimentId: inactiveExperiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
    });
    runtime.store.updateSession(inactiveExperimentSession.sessionId, { status: "stopped" });
    const inactiveSiblingSession = runtime.store.createSession({
      experimentId: runtime.experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
    });
    runtime.store.updateSession(inactiveSiblingSession.sessionId, { status: "stopped" });
    const nonActiveScopes: DesktopIdentityQueryConsentScope[] = [
      {
        projectId: unrelatedProjectStore.getProject().projectId,
        experimentId: unrelatedExperiment.experimentId,
        sessionId: unrelatedSession.sessionId,
        stationSnapshotId: runtime.snapshot.snapshotId,
      },
      {
        ...runtime.scope,
        experimentId: inactiveExperiment.experimentId,
        sessionId: inactiveExperimentSession.sessionId,
      },
      { ...runtime.scope, sessionId: inactiveSiblingSession.sessionId },
    ];

    for (const nonActiveScope of nonActiveScopes) {
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      let issueError: unknown;
      let wronglyIssuedReceipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        wronglyIssuedReceipt = runtime.driver.issueIdentityQueryConsentReceipt(nonActiveScope);
      } catch (error) {
        issueError = error;
      }

      const health = await runtime.driver.checkStation(
        nonActiveScope,
        wronglyIssuedReceipt ?? structuredClone(activeReceipt),
      );

      expect.soft(issueError instanceof Error ? issueError.message : "").toMatch(identityScopeRejectionPattern);
      expect.soft(wronglyIssuedReceipt).toBeUndefined();
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(health.failures.join(" ")).toMatch(identityScopeRejectionPattern);
    }

    const competingSession = runtime.store.createSession({
      experimentId: runtime.experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
    });
    const ambiguousScopes: DesktopIdentityQueryConsentScope[] = [
      runtime.scope,
      { ...runtime.scope, sessionId: competingSession.sessionId },
    ];
    for (const ambiguousScope of ambiguousScopes) {
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      let issueError: unknown;
      let wronglyIssuedReceipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        wronglyIssuedReceipt = runtime.driver.issueIdentityQueryConsentReceipt(ambiguousScope);
      } catch (error) {
        issueError = error;
      }

      const health = await runtime.driver.checkStation(
        ambiguousScope,
        wronglyIssuedReceipt ?? structuredClone(activeReceipt),
      );

      expect.soft(issueError instanceof Error ? issueError.message : "").toMatch(identityScopeRejectionPattern);
      expect.soft(wronglyIssuedReceipt).toBeUndefined();
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(health.failures.join(" ")).toMatch(identityScopeRejectionPattern);
    }
  });

  it("expires terminal Session consent authority while permitting a newly persisted control Session to receive renewed consent", async () => {
    for (const terminalStatus of ["stopped", "failed"] as const) {
      const runtime = identityConsentRuntime();
      const originalReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      runtime.store.updateSession(runtime.session.sessionId, { status: terminalStatus });
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      let terminalIssueError: unknown;
      let terminalReceipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        terminalReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      } catch (error) {
        terminalIssueError = error;
      }

      const terminalHealth = await runtime.driver.checkStation(
        runtime.scope,
        terminalReceipt ?? structuredClone(originalReceipt),
      );

      expect.soft(terminalIssueError instanceof Error ? terminalIssueError.message : "").toMatch(identityScopeRejectionPattern);
      expect.soft(terminalReceipt).toBeUndefined();
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(terminalHealth.failures.join(" ")).toMatch(identityScopeRejectionPattern);

      const resumedSession = runtime.store.createSession({
        experimentId: runtime.experiment.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
      });
      const resumedScope: DesktopIdentityQueryConsentScope = {
        ...runtime.scope,
        sessionId: resumedSession.sessionId,
      };
      runtime.rebindControlScope(resumedScope);
      let resumedIssueError: unknown;
      let resumedReceipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        resumedReceipt = runtime.driver.issueIdentityQueryConsentReceipt(resumedScope);
      } catch (error) {
        resumedIssueError = error;
      }
      expect.soft(resumedIssueError).toBeUndefined();
      expect.soft(resumedReceipt?.authority).toMatchObject(resumedScope);

      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      const resumedHealth = await runtime.driver.checkStation(resumedScope, structuredClone(resumedReceipt));
      expect.soft(structuredMcpCallHistory(runtime.mcp)).toEqual(consentedHealthCalls());
      expect.soft(runtime.readbackBatches).toEqual([
        [{ instrument: "source", parameter: "voltage", fresh: true }],
        [
          { instrument: "wrapper", parameter: "identity", fresh: true },
          { instrument: "wrapper", parameter: "firmware", fresh: true },
        ],
      ]);
      expect.soft(resumedHealth.failures).toEqual([]);

      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      const replayHealth = await runtime.driver.checkStation(resumedScope, structuredClone(originalReceipt));
      expect.soft(structuredMcpCallHistory(runtime.mcp)).toEqual(ordinaryHealthCalls());
      expect.soft(runtime.readbackBatches).toEqual([[
        { instrument: "source", parameter: "voltage", fresh: true },
      ]]);
      expect.soft(replayHealth.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
    }
  });

  it("does not transfer consent authority to a unique replacement Session until the control runtime explicitly rebinds", async () => {
    const runtime = identityConsentRuntime();
    const originalReceipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    runtime.store.updateSession(runtime.session.sessionId, {
      status: "stopped",
      endedAt: new Date().toISOString(),
    });
    const replacementSession = runtime.store.createSession({
      experimentId: runtime.experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
    });
    const replacementScope: DesktopIdentityQueryConsentScope = {
      ...runtime.scope,
      sessionId: replacementSession.sessionId,
    };
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);

    let prematureReceipt: DesktopIdentityQueryConsentReceipt | undefined;
    let prematureIssueError: unknown;
    try {
      prematureReceipt = runtime.driver.issueIdentityQueryConsentReceipt(replacementScope);
    } catch (error) {
      prematureIssueError = error;
    }
    const prematureHealth = await runtime.driver.checkStation(
      replacementScope,
      prematureReceipt ?? structuredClone(originalReceipt),
    );

    expect.soft(prematureIssueError instanceof Error ? prematureIssueError.message : "")
      .toMatch(controlBindingRejectionPattern);
    expect.soft(prematureReceipt).toBeUndefined();
    expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(runtime.readbackBatches).toEqual([]);
    expect.soft(prematureHealth.failures.join(" ")).toMatch(controlBindingRejectionPattern);

    runtime.rebindControlScope(replacementScope);
    const renewedReceipt = runtime.driver.issueIdentityQueryConsentReceipt(replacementScope);
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);
    const reboundHealth = await runtime.driver.checkStation(
      replacementScope,
      structuredClone(renewedReceipt),
    );

    expect(renewedReceipt.authority).toMatchObject(replacementScope);
    expectExactMcpHistory(runtime.mcp, consentedHealthCalls());
    expect(runtime.readbackBatches).toEqual([
      [{ instrument: "source", parameter: "voltage", fresh: true }],
      [
        { instrument: "wrapper", parameter: "identity", fresh: true },
        { instrument: "wrapper", parameter: "firmware", fresh: true },
      ],
    ]);
    expect(reboundHealth.failures).toEqual([]);
  });

  it("rejects unique persisted control metadata when the bound Project, Experiment, or Session differs", async () => {
    const bindingDrifts: Array<(scope: DesktopIdentityQueryConsentScope) => DesktopIdentityQueryConsentScope> = [
      (scope) => ({ ...scope, projectId: "qdprj_bound_elsewhere" }),
      (scope) => ({ ...scope, experimentId: "qdexp_bound_elsewhere" }),
      (scope) => ({ ...scope, sessionId: "qdsess_bound_elsewhere" }),
    ];

    for (const driftBinding of bindingDrifts) {
      const runtime = identityConsentRuntime();
      runtime.rebindControlScope(driftBinding(runtime.scope));
      runtime.mcp.callUnfiltered.mockClear();
      runtime.readbackBatches.splice(0);
      let issueError: unknown;
      let receipt: DesktopIdentityQueryConsentReceipt | undefined;
      try {
        receipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      } catch (error) {
        issueError = error;
      }
      const health = await runtime.driver.checkStation(runtime.scope, receipt);

      expect.soft(issueError instanceof Error ? issueError.message : "")
        .toMatch(controlBindingRejectionPattern);
      expect.soft(receipt).toBeUndefined();
      expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
      expect.soft(runtime.readbackBatches).toEqual([]);
      expect.soft(health.failures.join(" ")).toMatch(controlBindingRejectionPattern);
    }
  });

  it("rejects an internally valid snapshot-A scope and receipt after the active control binding switches to snapshot B", async () => {
    const runtime = identityConsentRuntime();
    const receiptA = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
    const snapshotB = cloneSnapshot(runtime.snapshot, "qdsnap_identity_consent_active_b");
    const descriptorB = structuredClone(runtime.descriptor);
    descriptorB.health.identityQueries = [{ instrument: "wrapper_b", parameter: "serial" }];
    const descriptorBText = JSON.stringify(descriptorB);
    writeFileSync(snapshotB.controlDescriptorPath, descriptorBText);
    snapshotB.controlDescriptorHash = sha256(descriptorBText);
    persistSnapshot(snapshotB);
    runtime.rebindControlSnapshot(snapshotB.snapshotId);
    runtime.mcp.callUnfiltered.mockClear();
    runtime.readbackBatches.splice(0);

    const health = await runtime.driver.checkStation(runtime.scope, structuredClone(receiptA));

    expect(receiptA.authority).toMatchObject(runtime.scope);
    expect.soft(runtime.readbackBatches).toEqual([]);
    expect.soft(runtime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(health.failures.length).toBeGreaterThan(0);
  });

  it("rejects a non-regular descriptor before issuing identity-query consent while replacement is armed", async () => {
    const issueRuntime = identityConsentRuntime();
    const issueReplacement = structuredClone(issueRuntime.descriptor);
    issueReplacement.safetyProvider.finalizationSummary += " replaced after validation";
    const issueExchange = await exchangeDescriptorAfterValidatedRead(issueRuntime.snapshot, issueReplacement, "replace");
    let issueError: unknown;
    try {
      issueRuntime.driver.issueIdentityQueryConsentReceipt(issueRuntime.scope);
    } catch (error) {
      issueError = error;
    } finally {
      await issueExchange.finish(issueError instanceof Error);
    }

    expect.soft(issueError).toBeInstanceOf(Error);
    expect.soft(issueRuntime.readbackBatches).toEqual([]);
    expect.soft(issueRuntime.mcp.callUnfiltered).not.toHaveBeenCalled();
  });

  it("rejects a non-regular descriptor before Station I/O while symlink exchange is armed", async () => {
    const checkRuntime = identityConsentRuntime();
    const validReceipt = checkRuntime.driver.issueIdentityQueryConsentReceipt(checkRuntime.scope);
    const checkReplacement = structuredClone(checkRuntime.descriptor);
    checkReplacement.safetyProvider.finalizationSummary += " symlinked after validation";
    const checkExchange = await exchangeDescriptorAfterValidatedRead(checkRuntime.snapshot, checkReplacement, "symlink");
    let checkError: unknown;
    let health: Awaited<ReturnType<LocalDesktopRuntimeDriver["checkStation"]>> | undefined;
    try {
      health = await checkRuntime.driver.checkStation(checkRuntime.scope, structuredClone(validReceipt));
    } catch (error) {
      checkError = error;
    } finally {
      const rejectedBeforeIo = checkError instanceof Error
        || Boolean(health?.failures.length && checkRuntime.mcp.callUnfiltered.mock.calls.length === 0);
      await checkExchange.finish(rejectedBeforeIo);
    }

    expect.soft(checkRuntime.readbackBatches).toEqual([]);
    expect.soft(checkRuntime.mcp.callUnfiltered).not.toHaveBeenCalled();
    expect.soft(checkError instanceof Error ? checkError.message : health?.failures.join(" ") ?? "").not.toBe("");
  });

  it("rejects post-issuance Station authority drift, including revision presence and query-set changes", async () => {
    const driftCases: Array<(runtime: ReturnType<typeof identityConsentRuntime>) => void> = [
      ({ snapshot }) => {
        const profile = `${readFileSync(snapshot.profilePath, "utf8")}# drift\n`;
        writeFileSync(snapshot.profilePath, profile);
        snapshot.profileHash = sha256(profile);
      },
      ({ descriptor, snapshot }) => {
        const changed = structuredClone(descriptor);
        changed.safetyProvider.finalizationSummary = `${changed.safetyProvider.finalizationSummary} changed`;
        const text = JSON.stringify(changed);
        writeFileSync(snapshot.controlDescriptorPath, text);
        snapshot.controlDescriptorHash = sha256(text);
      },
      ({ snapshot }) => { snapshot.stationRevisionId = sha256("station-revision-8"); },
      ({ snapshot }) => { snapshot.stationRevisionId = undefined; },
      ({ snapshot }) => { snapshot.stationRevisionManifestSha256 = sha256("station-revision-manifest-8"); },
      ({ snapshot }) => { snapshot.stationRevisionManifestSha256 = undefined; },
      ({ descriptor, snapshot }) => {
        const changed = structuredClone(descriptor);
        changed.health.identityQueries.push({ instrument: "wrapper", parameter: "serial" });
        const text = JSON.stringify(changed);
        writeFileSync(snapshot.controlDescriptorPath, text);
        snapshot.controlDescriptorHash = sha256(text);
      },
      ({ descriptor, snapshot }) => {
        const changed = structuredClone(descriptor);
        changed.health.identityQueries.pop();
        const text = JSON.stringify(changed);
        writeFileSync(snapshot.controlDescriptorPath, text);
        snapshot.controlDescriptorHash = sha256(text);
      },
      ({ descriptor, snapshot }) => {
        const changed = structuredClone(descriptor);
        changed.health.identityQueries[1] = { instrument: "wrapper", parameter: "serial" };
        const text = JSON.stringify(changed);
        writeFileSync(snapshot.controlDescriptorPath, text);
        snapshot.controlDescriptorHash = sha256(text);
      },
    ];

    for (const drift of driftCases) {
      const runtime = identityConsentRuntime();
      const receipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      drift(runtime);
      persistSnapshot(runtime.snapshot);
      runtime.mcp.callUnfiltered.mockClear();

      const health = await runtime.driver.checkStation(runtime.scope, structuredClone(receipt));

      expectExactMcpHistory(runtime.mcp, ordinaryHealthCalls());
      expect(health.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
    }

    const absentRevision = identityConsentRuntime();
    absentRevision.snapshot.stationRevisionId = undefined;
    absentRevision.snapshot.stationRevisionManifestSha256 = undefined;
    persistSnapshot(absentRevision.snapshot);
    const receipt = absentRevision.driver.issueIdentityQueryConsentReceipt(absentRevision.scope);
    absentRevision.snapshot.stationRevisionId = sha256("station-revision-added");
    absentRevision.snapshot.stationRevisionManifestSha256 = sha256("station-revision-manifest-added");
    persistSnapshot(absentRevision.snapshot);
    absentRevision.mcp.callUnfiltered.mockClear();
    const health = await absentRevision.driver.checkStation(absentRevision.scope, structuredClone(receipt));
    expectExactMcpHistory(absentRevision.mcp, ordinaryHealthCalls());
    expect(health.failures.join(" ")).toMatch(/identity.*receipt.*invalid|invalid.*identity.*receipt/i);
  });

  it("revalidates active and pinned authority after awaited ordinary readiness I/O and before identity I/O", async () => {
    type RaceCase = {
      name: string;
      phase: "pre-identity";
      drift: (runtime: ReturnType<typeof identityConsentRuntime>) => void;
    } | {
      name: string;
      phase: "identity-retry";
    };
    const driftCases: RaceCase[] = [
      {
        name: "active Session becomes terminal",
        phase: "pre-identity",
        drift: (runtime) => {
          runtime.store.updateSession(runtime.session.sessionId, {
            status: "stopped",
            endedAt: new Date().toISOString(),
          });
        },
      },
      {
        name: "descriptor bytes, hash, and identity set change",
        phase: "pre-identity",
        drift: (runtime) => {
          const descriptor = structuredClone(runtime.descriptor);
          descriptor.health.identityQueries = [{ instrument: "wrapper", parameter: "identity" }];
          const descriptorText = JSON.stringify(descriptor);
          writeFileSync(runtime.snapshot.controlDescriptorPath, descriptorText);
          runtime.snapshot.controlDescriptorHash = sha256(descriptorText);
          persistSnapshot(runtime.snapshot);
        },
      },
      {
        name: "identity retry cannot cross into a replacement MCP and control binding",
        phase: "identity-retry",
      },
    ];

    const identityBatches = (
      batches: ReturnType<typeof identityConsentRuntime>["readbackBatches"],
    ) => batches.filter((batch) => batch.some((query) => (
      query.instrument === "wrapper"
      && (query.parameter === "identity" || query.parameter === "firmware")
    )));

    for (const race of driftCases) {
      const runtime = identityConsentRuntime();
      const receipt = runtime.driver.issueIdentityQueryConsentReceipt(runtime.scope);
      let health: Awaited<ReturnType<LocalDesktopRuntimeDriver["checkStation"]>>;
      let forbiddenIdentityBatches: ReturnType<typeof identityBatches>;

      if (race.phase === "pre-identity") {
        const gate = pauseAfterOrdinaryHealthReadback(runtime);
        const pendingHealth = runtime.driver.checkStation(runtime.scope, structuredClone(receipt));
        await gate.reached;
        try {
          race.drift(runtime);
        } finally {
          gate.release();
        }
        health = await pendingHealth;
        forbiddenIdentityBatches = identityBatches(runtime.readbackBatches);
      } else {
        const replacement = identityConsentRuntime();
        const originalCall = runtime.mcp.callUnfiltered.getMockImplementation();
        if (!originalCall) throw new Error("Identity-consent MCP test double has no implementation.");
        let markFirstIdentity!: () => void;
        const firstIdentityReached = new Promise<void>((resolve) => { markFirstIdentity = resolve; });
        let identityAttempts = 0;
        runtime.mcp.callUnfiltered.mockImplementation(async (toolName, input) => {
          if (toolName === "qcodes_get_parameter_values") {
            const queries = JSON.parse(String(input.queries)) as Array<{
              instrument: string;
              parameter: string;
              fresh: true;
            }>;
            if (identityBatches([queries]).length > 0 && identityAttempts++ === 0) {
              runtime.readbackBatches.push(structuredClone(queries));
              markFirstIdentity();
              return queries.map((query) => ({
                query,
                instrument: query.instrument,
                parameter: query.parameter,
                source: "cache",
                stale: true,
                rate_limited: true,
              }));
            }
          }
          return originalCall(toolName, input);
        });

        vi.useFakeTimers();
        try {
          const pendingHealth = runtime.driver.checkStation(runtime.scope, structuredClone(receipt));
          await firstIdentityReached;
          await vi.advanceTimersByTimeAsync(0);
          const runtimeInternals = runtime.driver as unknown as {
            mcp: typeof runtime.mcp;
            controlBinding: unknown;
          };
          const replacementInternals = replacement.driver as unknown as {
            controlBinding: unknown;
          };
          runtimeInternals.mcp = replacement.mcp;
          runtimeInternals.controlBinding = replacementInternals.controlBinding;
          await vi.advanceTimersByTimeAsync(100);
          health = await pendingHealth;
        } finally {
          vi.useRealTimers();
        }
        expect.soft(identityBatches(runtime.readbackBatches), race.name).toHaveLength(1);
        forbiddenIdentityBatches = identityBatches(replacement.readbackBatches);
      }

      const ordinaryBatches = runtime.readbackBatches.filter((batch) => (
        batch.length === 1
        && batch[0]?.instrument === "source"
        && batch[0].parameter === "voltage"
      ));
      expect.soft(ordinaryBatches, race.name).toEqual([[
        { instrument: "source", parameter: "voltage", fresh: true },
      ]]);
      expect.soft(forbiddenIdentityBatches, race.name).toEqual([]);
      expect.soft(health.failures.length, race.name).toBeGreaterThan(0);
    }
  });

  it("performs zero identity I/O when runtime prerequisites fail even with an otherwise valid receipt", async () => {
    const { driver, mcp, scope } = identityConsentRuntime({ prerequisitesReady: false });
    const receipt = driver.issueIdentityQueryConsentReceipt(scope);

    const health = await driver.checkStation(scope, structuredClone(receipt));

    expectExactMcpHistory(mcp, ordinaryHealthCalls());
    expect(health.failures.join(" ")).toMatch(/server.*not running|prerequisite|readiness/i);
  });

  it("keeps repeated live observability polling on ordinary readbacks only", async () => {
    const { driver, mcp, readbackBatches, scope, snapshot } = identityConsentRuntime();
    const receipt = driver.issueIdentityQueryConsentReceipt(scope);
    await driver.checkStation(scope, receipt);
    readbackBatches.splice(0);
    mcp.callUnfiltered.mockClear();

    await driver.readLiveObservability(snapshot.snapshotId);
    await driver.readLiveObservability(snapshot.snapshotId);

    expect(readbackBatches).toEqual([
      [{ instrument: "source", parameter: "voltage", fresh: true }],
      [{ instrument: "source", parameter: "voltage", fresh: true }],
    ]);
    expectExactMcpHistory(mcp, [
      readbackCall([{ instrument: "source", parameter: "voltage", fresh: true }]),
      ["measureit_get_status", { detailed: true }],
      readbackCall([{ instrument: "source", parameter: "voltage", fresh: true }]),
      ["measureit_get_status", { detailed: true }],
    ]);
  });
});

describe.skipIf(process.env.QDEVBOT_REAL_RUNTIME_TEST !== "1")("LocalDesktopRuntimeDriver integration", () => {
  it("starts the real stack, executes its publisher in the control kernel, and refuses readiness without consent", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-real-runtime-"));
    roots.push(root);
    const projectPath = join(root, "project");
    const store = DesktopProjectStore.create(projectPath, "Runtime Integration");
    const projectShadowMarker = join(root, "project-shadow-imported.txt");
    writeFileSync(join(projectPath, "secrets.py"), [
      "from pathlib import Path",
      `Path(${JSON.stringify(projectShadowMarker)}).write_text('unsafe project import')`,
      "raise RuntimeError('Project shadow module must never load during managed runtime startup')",
      "",
    ].join("\n"));
    const registry = new DesktopStationRegistry(join(root, "stations"));
    const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
    const experiment = store.createExperiment({ name: "Simulator", stationId: station.stationId });
    const driver = new LocalDesktopRuntimeDriver({
      pythonPath: "/Users/andrewwayne/anaconda3/envs/instrMCPdev/bin/python",
      runtimeRoot: join(root, "runtime"),
      startTimeoutMs: 60_000,
    });
    const identity = driver.getRuntimeIdentity();
    const snapshot = registry.snapshot(projectPath, station.stationId, identity);
    store.freezeExperimentStation(experiment.experimentId, snapshot.snapshotId);
    const session = store.createSession({
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      profile: "measurement",
    });

    try {
      const server = await driver.startProjectServer(projectPath);
      expect(existsSync(projectShadowMarker)).toBe(false);
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/lab\?token=/);
      const jupyterPage = await fetch(server.url);
      expect(jupyterPage.ok).toBe(true);
      expect(jupyterPage.headers.get("content-security-policy")).toContain(
        "frame-ancestors 'self' vscode-file://vscode-app vscode-webview: https://*.vscode-cdn.net",
      );

      const analysis = await driver.startKernel(projectPath, experiment.experimentId, "analysis");
      expect(analysis.kernelId).toEqual(expect.any(String));
      await driver.stopKernel(analysis.kernelId);

      const control = await driver.startKernel(
        projectPath,
        experiment.experimentId,
        "control",
        snapshot.snapshotId,
      );
      expect(existsSync(projectShadowMarker)).toBe(false);
      const endpoint = await driver.bindInstrMcp(control.kernelId, snapshot.snapshotId);
      const health = await driver.checkStation({
        projectId: store.getProject().projectId,
        experimentId: experiment.experimentId,
        sessionId: session.sessionId,
        stationSnapshotId: snapshot.snapshotId,
      });
      const outputDirectory = join(projectPath, "data", experiment.experimentId);
      mkdirSync(outputDirectory, { recursive: true });
      const outputContent = "gate_x,gate_y,current\n0,0,1\n1,0,2\n0,1,3\n1,1,4\n";
      writeFileSync(join(outputDirectory, "map.csv"), outputContent);
      const publishPayload = {
        measurements: [{
          measurementId: "real-map",
          completed: 4,
          total: 4,
          unit: "points",
          status: "completed",
          series: { current: [{ x: 0, y: 1 }, { x: 1, y: 2 }] },
          map: {
            xChannel: "gate_x",
            yChannel: "gate_y",
            valueChannel: "current",
            width: 2,
            height: 2,
            values: [1, 2, 3, 4],
          },
        }],
        outputs: [{
          outputId: "real-map-csv-v1",
          measurementId: "real-map",
          relativePath: `data/${experiment.experimentId}/map.csv`,
          sourceKind: "qdevbot",
        }],
      };
      const publisherProbe = [
        "import json, pathlib, queue, sys, time",
        "from jupyter_client import BlockingKernelClient",
        "matches = list(pathlib.Path(sys.argv[1]).glob('**/kernel-' + sys.argv[2] + '.json'))",
        "assert len(matches) == 1, matches",
        "payload = json.loads(sys.argv[3])",
        "client = BlockingKernelClient(connection_file=str(matches[0]))",
        "client.load_connection_file()",
        "client.start_channels()",
        "try:",
        "    client.wait_for_ready(timeout=15)",
        "    message_id = client.execute('qdevbot_publish_observability(' + repr(payload) + ')', store_history=False, allow_stdin=False)",
        "    deadline = time.monotonic() + 15",
        "    while time.monotonic() < deadline:",
        "        try:",
        "            reply = client.get_shell_msg(timeout=1)",
        "        except queue.Empty:",
        "            continue",
        "        if reply.get('parent_header', {}).get('msg_id') != message_id:",
        "            continue",
        "        assert reply.get('header', {}).get('msg_type') == 'execute_reply', reply",
        "        assert reply.get('content', {}).get('status') == 'ok', reply",
        "        break",
        "    else:",
        "        raise RuntimeError('publisher execute reply timed out')",
        "finally:",
        "    client.stop_channels()",
      ].join("\n");
      execFileSync("/Users/andrewwayne/anaconda3/envs/instrMCPdev/bin/python", [
        "-c",
        publisherProbe,
        join(root, "runtime"),
        control.kernelId,
        JSON.stringify(publishPayload),
      ], { timeout: 40_000 });
      const live = await driver.readLiveObservability(snapshot.snapshotId);
      expect(existsSync(join(projectPath, "data", experiment.experimentId, "qcodes.db"))).toBe(true);

      expect(endpoint).toEqual({
        url: "http://127.0.0.1:8123/mcp",
        transport: "http",
        local: true,
      });
      expect(health).toMatchObject({
        endpointStatus: "reachable",
        failures: ["InstrMCP consent frontend is not attested for the active control kernel."],
        instruments: [expect.objectContaining({
          id: "demo_gate",
          status: "healthy",
          limits: { "dac1.min": -1, "dac1.max": 1 },
        })],
      });
      expect(health.instruments.map((instrument) => instrument.id)).toEqual(["demo_gate"]);
      expect(live).toMatchObject({
        checkedAt: expect.any(String),
        readings: [{ instrumentId: "demo_gate", values: { dac1: 0 } }],
        consentEvents: [],
        measurements: [{
          measurementId: "real-map",
          completed: 4,
          total: 4,
          status: "completed",
          series: { current: [{ x: 0, y: 1 }, { x: 1, y: 2 }] },
          map: { width: 2, height: 2, values: [1, 2, 3, 4] },
        }],
        outputs: [{
          outputId: "real-map-csv-v1",
          measurementId: "real-map",
          relativePath: `data/${experiment.experimentId}/map.csv`,
          sourceKind: "qdevbot",
          contentSha256: createHash("sha256").update(outputContent).digest("hex"),
        }],
      });
      await driver.stopKernel(control.kernelId);
      await expect(driver.requestEmergencyStop(snapshot.snapshotId, {
        operationId: "runtime-smoke-emergency",
        reason: "prove the provider does not depend on the kernel",
      })).resolves.toEqual({ finalReadbacks: { "demo_gate.dac1": 0 } });
      await driver.stopProjectServer();

      const restartedDesktop = new LocalDesktopRuntimeDriver({
        projectPath,
        pythonPath: "/Users/andrewwayne/anaconda3/envs/instrMCPdev/bin/python",
        runtimeRoot: join(root, "runtime-restarted"),
      });
      await expect(restartedDesktop.verifySafetyState(snapshot.snapshotId)).resolves.toEqual({
        safe: true,
        failedInstruments: [],
        readbacks: { "demo_gate.dac1": 0 },
      });
      await restartedDesktop.stopProjectServer();
    } finally {
      await driver.stopProjectServer();
    }
  }, 90_000);
});
