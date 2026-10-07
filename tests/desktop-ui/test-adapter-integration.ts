/**
 * Integration test: the webview's real DesktopClient + in-process transport
 * running against the backend's REAL DesktopAdapter with a fake Agent bridge
 * (no LLM). This is the anti-mock guarantee: the same client calls that the
 * UI makes are exercised against real backend behavior — project store,
 * recents, station registry, config service, and harness slash completion.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  DESKTOP_ADAPTER_CAPABILITIES,
  DESKTOP_SCHEMA_VERSION,
  type DesktopEvent,
} from "../../src/desktop/contract.js";
import {
  DesktopAdapter,
  type DesktopAgentBridge,
  type DesktopAgentBridgeEvent,
} from "../../src/desktop/adapter.js";
import { DesktopConfigService } from "../../src/desktop/config-service.js";
import { DesktopRecentProjects } from "../../src/desktop/recent-projects.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { createInProcessTransport } from "../../desktop/webview/src/transport/inprocess";
import { fixtureHarnessState } from "../../desktop/webview/src/transport/fixtures";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "../desktop/posix-support.js";

class FakeBridge implements DesktopAgentBridge {
  readonly sessionRef = "fake-qdevbot-session-ref";
  readonly prompted: string[] = [];
  aborted = false;
  disposed = false;
  private readonly listeners = new Set<(event: DesktopAgentBridgeEvent) => void>();

  async prompt(text: string): Promise<void> {
    this.prompted.push(text);
    this.publish({ eventType: "agent.turn.started", payload: {} });
    this.publish({ eventType: "agent.message.delta", payload: { text: `Fake reply to: ${text}` } });
    this.publish({
      eventType: "agent.tool.started",
      payload: {
        toolCallId: "fake-tool-1",
        name: "instrmcp",
        input: { tool: "qcodes_get_parameter_values", args: { keys: ["field"] }, apiKey: "sk-hidden-input" },
      },
    });
    this.publish({
      eventType: "agent.tool.completed",
      payload: {
        toolCallId: "fake-tool-1",
        name: "instrmcp",
        output: { field_T: 0, authorization: "Bearer hidden-output" },
        isError: false,
      },
    });
    this.publish({ eventType: "agent.turn.completed", payload: { usage: { totalTokens: 10 } } });
  }

  async abort(): Promise<void> {
    this.aborted = true;
  }

  async reconcileForStop() {
    this.aborted = true;
    return {
      sessionAbortRequested: true as const,
      sessionAbortError: null,
      agentTurnRemaining: false,
      modeAbortRequested: false,
      modeRemaining: false,
      background: { requestedIds: [], remainingIds: [] },
      subagents: { requestedIds: [], remainingIds: [] },
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }

  async continueAfterResume(): Promise<void> {}

  subscribe(listener: (event: DesktopAgentBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getHarnessState() {
    return fixtureHarnessState();
  }

  getInstrMcpConfiguration() {
    return { available: false, connected: false, tools: [], instruments: [], paramFilter: { enabled: true, drivers: {} } };
  }

  setInstrMcpToolEnabled(): never {
    throw new Error("InstrMCP is not available in this fixture.");
  }

  setInstrMcpParamFilter(): never {
    throw new Error("InstrMCP is not available in this fixture.");
  }

  private publish(event: DesktopAgentBridgeEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

describe("webview client ↔ real DesktopAdapter (fake bridge)", () => {
  let root: string;
  let adapter: DesktopAdapter;
  let client: DesktopClient;
  let bridge: FakeBridge;
  let events: DesktopEvent[];
  // `ps` is POSIX-only. Windows reports the same pair — pid and full command
  // line — through CIM, and the separators differ too, so both the table and
  // the paths inside it are normalized to one shape before matching.
  const processTable = (): string => (
    process.platform === "win32"
      ? execFileSync("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }",
      ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
      : execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
  );

  const qdevbotJupyterPids = (projectRoot: string): Set<string> => new Set(
    processTable()
      .split("\n")
      .map((line) => line.replace(/\\/g, "/"))
      .filter((line) => line.includes("jupyter-lab --no-browser --config=") && line.includes("/.qdevbot/runtime/desktop/"))
      .filter((line) => {
        const configPath = line.match(/--config=([^\s]+)/)?.[1];
        if (!configPath) return false;
        try {
          return readFileSync(configPath, "utf8").replace(/\\\\/g, "/").includes(projectRoot.replace(/\\/g, "/"));
        } catch {
          return false;
        }
      })
      .map((line) => line.trim().split(/\s+/, 1)[0]!)
      .filter(Boolean),
  );

  beforeEach(() => {
    // realpath: macOS symlinks /var → /private/var, and the backend
    // normalizes project paths before recording them.
    root = realpathSync(mkdtempSync(join(tmpdir(), "qdb-desktop-ui-")));
    bridge = new FakeBridge();
    events = [];
    const transport = createInProcessTransport({
      handle: (request) => adapter.handle(request),
    });
    adapter = new DesktopAdapter({
      createAgentBridge: async () => bridge,
      emitEvent: (event) => transport.emitEvent(event),
      configService: new DesktopConfigService(join(root, "config")),
      recentProjects: new DesktopRecentProjects(join(root, "recent.json")),
      stationRegistry: new DesktopStationRegistry(join(root, "stations")),
    });
    client = new DesktopClient(transport);
    client.onAny((event) => events.push(event));
  });

  afterEach(async () => {
    await adapter.dispose();
    expect([...qdevbotJupyterPids(root)]).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  it("creates and initializes a Project with full contract capabilities", async () => {
    const projectPath = join(root, "proj");
    const { project } = await client.call("project.create", { path: projectPath, name: "Integration" });
    expect(project.name).toBe("Integration");
    expect(project.experiments).toEqual([]);

    const init = await client.call("initialize", { projectPath });
    expect(new Set(init.capabilities)).toEqual(new Set(DESKTOP_ADAPTER_CAPABILITIES));
    expect(init.runtime.agent).toBe("ready");
    expect(init.project.projectId).toBe(project.projectId);

    const harnessEvents = events.filter((event) => event.eventType === "harness.state");
    expect(harnessEvents.length).toBeGreaterThan(0);
    const harness = harnessEvents.at(-1)!.payload as { model: { provider: string } };
    expect(harness.model.provider).toBe("anthropic");
  });

  it("opens a local Project in named offline mode when exact model configuration is absent", async () => {
    const offlineEvents: DesktopEvent[] = [];
    let offlineAdapter!: DesktopAdapter;
    const offlineTransport = createInProcessTransport({
      handle: (request) => offlineAdapter.handle(request),
    });
    offlineAdapter = new DesktopAdapter({
      createAgentBridge: async () => {
        throw new Error("Exact model anthropic/claude-sonnet-4-5 is not configured and available; fallback is disabled for Desktop Sessions.");
      },
      emitEvent: (event) => offlineTransport.emitEvent(event),
      configService: new DesktopConfigService(join(root, "offline-config")),
      recentProjects: new DesktopRecentProjects(join(root, "offline-recent.json")),
      stationRegistry: new DesktopStationRegistry(join(root, "offline-stations")),
    });
    const offlineClient = new DesktopClient(offlineTransport);
    offlineClient.onAny((event) => offlineEvents.push(event));
    try {
      const projectPath = join(root, "offline-project");
      const { project } = await offlineClient.call("project.create", { path: projectPath, name: "Offline" });
      const initialized = await offlineClient.call("initialize", { projectPath });
      expect(initialized.project.projectId).toBe(project.projectId);
      expect(initialized.runtime.agent).toBe("stopped");
      expect(offlineEvents.find((event) => event.eventType === "agent.error")?.payload).toMatchObject({
        recoverable: true,
      });
      expect(offlineEvents.find((event) => event.eventType === "notification")?.payload).toMatchObject({
        title: "Agent unavailable",
      });
    } finally {
      await offlineAdapter.dispose();
    }
  });

  it("streams agent events as contract envelopes and completes slash prefixes with the real harness registry", async () => {
    const projectPath = join(root, "proj");
    await client.call("project.create", { path: projectPath, name: "Integration" });
    await client.call("initialize", { projectPath });
    events = [];

    const { accepted } = await client.call("prompt", { text: "check the magnet" });
    expect(accepted).toBe(true);
    expect(bridge.prompted).toEqual(["check the magnet"]);

    const types = events.map((event) => event.eventType);
    expect(types).toContain("agent.turn.started");
    expect(types).toContain("agent.message.delta");
    expect(types).toContain("agent.tool.started");
    expect(types).toContain("agent.tool.completed");
    expect(types).toContain("agent.turn.completed");
    for (const event of events) {
      expect(event.schemaVersion).toBe(DESKTOP_SCHEMA_VERSION);
    }

    const { candidates } = await client.call("complete", { text: "/go", cursor: 3 });
    expect(candidates.map((candidate) => candidate.value)).toContain("/goal");

    const { aborted } = await client.call("abort", {});
    expect(aborted).toBe(true);
    expect(bridge.aborted).toBe(true);
  });

  it("persists BYOK provider, default model, and thinking level through the real config service", async () => {
    const before = await client.call("config.get", {});
    expect(before.configuredProviders).toEqual([]);
    expect(before.thinkingLevel).toBeTruthy();

    const saved = await client.call("config.saveProvider", {
      provider: "openai",
      apiKey: "sk-test-key",
      defaultModel: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    expect(saved.saved).toBe(true);
    expect(saved.defaultModel).toBe("openai/gpt-5.6-terra");
    expect(saved.thinkingLevel).toBe("xhigh");

    const after = await client.call("config.get", {});
    expect(after.configuredProviders).toEqual([
      { provider: "openai", baseUrl: undefined, hasCredential: true },
    ]);
    expect(after.defaultModel).toBe("openai/gpt-5.6-terra");
    expect(after.thinkingLevel).toBe("xhigh");

    const { models } = await client.call("model.list", { provider: "openai" });
    expect(models.map((model) => model.modelId)).toContain("gpt-5.6-terra");
  });

  it("records and lists recent Projects through the real store", async () => {
    const projectPath = join(root, "proj");
    await client.call("project.create", { path: projectPath, name: "Integration" });

    const { projects } = await client.call("project.recent.list", {});
    expect(projects).toHaveLength(1);
    // Oracle is the real canonical path: the product realpaths before
    // storing, and macOS symlinks /var → /private/var. Never expect the
    // raw input path.
    expect(projects[0]).toMatchObject({ name: "Integration", path: realpathSync(projectPath), available: true });
  });

  it("creates the tutorial Project with a simulated Station and lists stations globally", async () => {
    const tutorialPath = join(root, "tutorial");
    const { project, experiment, station } = await client.call("tutorial.create", { path: tutorialPath });
    expect(project.name).toContain("Tutorial");
    expect(experiment.name).toContain("Simulated");
    expect(station.name).toContain("Simulated");

    const { stations } = await client.call("station.list", {});
    expect(stations.map((item) => item.stationId)).toContain(station.stationId);

    const endpoint = await client.call("station.endpoint.add", {
      name: "Rack PC",
      endpoint: { url: "http://192.168.1.20:3000", transport: "http", local: false },
    });
    expect(endpoint.station.name).toBe("Rack PC");
  });

  it("station.import accepts valid YAML without a descriptor as missing-safety, and rejects an invalid descriptor", async () => {
    const { stations: before } = await client.call("station.list", {});
    const externalProfile = join(root, "external-station.yaml");
    // Valid QCoDeS station YAML, no companion station.control.json.
    writeFileSync(
      externalProfile,
      [
        "instruments:",
        "  mock_dac:",
        "    type: qcodes.instrument_drivers.mock_instruments.MockDAC",
        "    init:",
        "      num_channels: 1",
        "",
      ].join("\n"),
      "utf8",
    );

    // Importable but NOT control-ready: persisted with missing-safety.
    const imported = await client.call("station.import", {
      sourcePath: externalProfile,
      name: "External Lab",
    });
    expect(imported.station.name).toBe("External Lab");
    expect(imported.station.origin).toBe("import");
    expect(imported.station.controlReadiness).toBe("missing-safety");
    const opened = await client.call("station.assistant.import.open", { stationId: imported.station.stationId });
    const reopened = await client.call("station.assistant.import.open", { stationId: imported.station.stationId });
    expect(reopened.draft).toEqual(opened.draft);
    expect(opened.draft).toMatchObject({
      name: "External Lab",
      revision: 1,
      importSource: {
        stationId: imported.station.stationId,
        stationProfileSha256: imported.station.profileHash,
        controlReadiness: "missing-safety",
        instruments: [{ name: "mock_dac", driverType: "qcodes.instrument_drivers.mock_instruments.MockDAC" }],
      },
    });
    expect((await client.call("station.assistant.draft.list", {})).drafts).toContainEqual(opened.draft);
    let after = (await client.call("station.list", {})).stations;
    expect(after).toHaveLength(before.length + 1);

    // An invalid control descriptor must fail closed and persist nothing.
    writeFileSync(join(root, "external-station.control.json"), "{ not valid json", "utf8");
    await expect(
      client.call("station.import", { sourcePath: externalProfile, name: "External Lab 2" }),
    ).rejects.toMatchObject({ name: "DesktopRequestError" });
    after = (await client.call("station.list", {})).stations;
    expect(after).toHaveLength(before.length + 1);
  });

  it("station.import removes implicit startup writes and monitoring before persisting the Library profile", async () => {
    const externalProfile = join(root, "unsafe-automatic-actions.yaml");
    writeFileSync(
      externalProfile,
      [
        "instruments:",
        "  mock_dac:",
        "    type: qcodes.instrument_drivers.mock_instruments.MockDAC",
        "    init:",
        "      num_channels: 1",
        "    parameters:",
        "      ch01.voltage:",
        "        initial_value: 0.25",
        "        monitor: true",
        "        limits: [-1, 1]",
        "",
      ].join("\n"),
      "utf8",
    );

    const imported = await client.call("station.import", {
      sourcePath: externalProfile,
      name: "Safe imported DAC",
    });
    const persisted = readFileSync(join(root, "stations", imported.station.stationId, "station.yaml"), "utf8");
    expect(persisted).not.toContain("initial_value");
    expect(persisted).not.toContain("monitor");
    expect(parseYaml(persisted)).toMatchObject({
      instruments: {
        mock_dac: {
          parameters: { "ch01.voltage": { limits: [-1, 1] } },
        },
      },
    });
    expect(events).toContainEqual(expect.objectContaining({
      eventType: "notification",
      payload: expect.objectContaining({ title: "Automatic Station actions removed" }),
    }));
  });

  it("station.import rejects linked, oversized, and ambiguous inputs before any Library or draft mutation", async () => {
    const validYaml = [
      "instruments:",
      "  mock_dac:",
      "    type: qcodes.instrument_drivers.mock_instruments.MockDAC",
      "    init:",
      "      num_channels: 1",
      "",
    ].join("\n");
    const beforeStations = (await client.call("station.list", {})).stations;
    const beforeDrafts = (await client.call("station.assistant.draft.list", {})).drafts;

    const target = join(root, "linked-target.yaml");
    const linked = join(root, "linked-station.yaml");
    writeFileSync(target, validYaml, "utf8");
    if (symlinksAllowed(root)) {
      symlinkSync(target, linked);
      await expect(client.call("station.import", { sourcePath: linked, name: "Linked" }))
        .rejects.toMatchObject({ name: "DesktopRequestError", message: expect.stringMatching(/linked|unsafe/i) });
    } else {
      expectSymlinkPlantingRefused(target, linked);
    }

    const oversized = join(root, "oversized.yaml");
    writeFileSync(oversized, `#${"x".repeat(256 * 1024)}\n`, "utf8");
    await expect(client.call("station.import", { sourcePath: oversized, name: "Oversized" }))
      .rejects.toMatchObject({ name: "DesktopRequestError", message: expect.stringMatching(/262144 bytes/i) });

    const ambiguous = join(root, "ambiguous.yaml");
    writeFileSync(ambiguous, validYaml, "utf8");
    writeFileSync(join(root, "station.control.json"), "{}\n", "utf8");
    writeFileSync(join(root, "ambiguous.control.json"), "{}\n", "utf8");
    await expect(client.call("station.import", { sourcePath: ambiguous, name: "Ambiguous" }))
      .rejects.toMatchObject({ name: "DesktopRequestError", message: expect.stringMatching(/multiple companion/i) });

    expect((await client.call("station.list", {})).stations).toEqual(beforeStations);
    expect((await client.call("station.assistant.draft.list", {})).drafts).toEqual(beforeDrafts);
  });

  it("station.assistant.import.open rejects a changed Library copy before creating a hash-mismatched draft", async () => {
    const profile = join(root, "tamper-source.yaml");
    writeFileSync(profile, [
      "instruments:",
      "  original:",
      "    type: qcodes.instrument_drivers.mock_instruments.MockDAC",
      "    init:",
      "      num_channels: 1",
      "",
    ].join("\n"), "utf8");
    const imported = await client.call("station.import", { sourcePath: profile, name: "Tamper source" });
    const beforeDrafts = (await client.call("station.assistant.draft.list", {})).drafts;
    writeFileSync(imported.station.profilePath, [
      "instruments:",
      "  substituted:",
      "    type: qcodes.instrument_drivers.mock_instruments.MockDAC",
      "    init:",
      "      num_channels: 1",
      "",
    ].join("\n"), "utf8");

    await expect(client.call("station.assistant.import.open", { stationId: imported.station.stationId }))
      .rejects.toMatchObject({ name: "DesktopRequestError", message: expect.stringMatching(/changed after Library validation/i) });
    expect((await client.call("station.assistant.draft.list", {})).drafts).toEqual(beforeDrafts);
  });

  it("STA-INT: assistant catalog → draft.validate → station.create through the real adapter", async () => {
    // Real catalog: instrMCP-sourced identity, schema hash, verified drivers.
    const { catalog } = await client.call("station.assistant.catalog", {});
    expect(["pinned-git-ref", "bundled-fallback"]).toContain(catalog.source.sourceKind);
    expect(catalog.source.repositoryRef).toBe("origin/main");
    expect(catalog.source.revision).toBe("7f5d8544dc107da995e0f99f78b19083dd005f49");
    expect(catalog.source.stationExampleHash).toBe("e09aa4f05e73715f751422339459a56d47dd777a03f7163edc7af3460b34cee4");
    if (catalog.source.sourceKind === "bundled-fallback") {
      expect(catalog.source.repositoryPath).toBe("bundled:instrMCP");
      expect(catalog.source.fallbackReason).toMatch(/pinned local Git object/i);
    } else {
      expect(catalog.source.fallbackReason).toBeUndefined();
    }
    expect(catalog.source.repositoryPath).toContain("instrMCP");
    expect(catalog.source.qcodesVersion).toBeTruthy();
    expect(catalog.source.qcodesSchemaHash).toBeTruthy();
    expect(Array.isArray(catalog.verifiedExampleDrivers)).toBe(true);
    expect(catalog.verifiedExampleDrivers.length).toBeGreaterThan(0);
    // Safe starter never writes hardware implicitly; canonical shows the difference.
    expect(catalog.safeStarterYaml).not.toMatch(/^\s*initial_value:/m);
    expect(catalog.canonicalExampleYaml).toContain("instruments:");
    expect(catalog.safetyPolicy.implicitInitialValuesAllowed).toBe(false);

    // Real validation: an empty-instruments draft gets genuine issues.
    const bad = await client.call("station.draft.validate", {
      name: "Bad",
      stationYaml: "instruments: {}\n",
    });
    expect(bad.validation.importable).toBe(false);
    expect(bad.validation.issues.some((issue) => issue.code === "NO_INSTRUMENTS")).toBe(true);
    expect(bad.validation.userDriverCodeExecuted).toBe(false);

    // Valid YAML without descriptor: importable, missing-safety, hashed.
    const good = await client.call("station.draft.validate", {
      name: "Integration Station",
      stationYaml:
        "instruments:\n  mock_dac:\n    type: qcodes.instrument_drivers.mock_instruments.MockDAC\n    init:\n      num_channels: 1\n",
    });
    expect(good.validation.importable).toBe(true);
    expect(good.validation.controlReadiness).toBe("missing-safety");
    expect(good.validation.validatedHash).toBeTruthy();

    // TOCTOU: a wrong validatedHash must be rejected.
    await expect(
      client.call("station.create", {
        name: "Integration Station",
        stationYaml:
          "instruments:\n  mock_dac:\n    type: qcodes.instrument_drivers.mock_instruments.MockDAC\n    init:\n      num_channels: 1\n",
        validatedHash: "tampered-hash",
      }),
    ).rejects.toMatchObject({ name: "DesktopRequestError" });

    // Correct hash creates; the Station is visible in the global list.
    const created = await client.call("station.create", {
      name: "Integration Station",
      stationYaml:
        "instruments:\n  mock_dac:\n    type: qcodes.instrument_drivers.mock_instruments.MockDAC\n    init:\n      num_channels: 1\n",
      validatedHash: good.validation.validatedHash!,
    });
    expect(created.station.controlReadiness).toBe("missing-safety");
    expect(created.station.origin).toBe("legacy-create");
    await expect(client.call("station.assistant.import.open", { stationId: created.station.stationId }))
      .rejects.toMatchObject({ name: "DesktopRequestError", message: expect.stringMatching(/imported local Library Station/i) });
    const { stations } = await client.call("station.list", {});
    expect(stations.map((station) => station.stationId)).toContain(created.station.stationId);
  });

  it("AUD-INT: audit.list pages real audit entries written by adapter actions", async () => {
    // tutorial.create + dashboard.layout.save write real audit entries
    // through the backend audit store (not a mock).
    const tutorialPath = join(root, "tutorial-audit");
    const { experiment } = await client.call("tutorial.create", { path: tutorialPath });
    const { project } = await client.call("project.open", { path: tutorialPath });
    await client.call("dashboard.layout.save", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      layout: {
        experimentId: experiment.experimentId,
        name: "audit-fixture",
        cards: [],
        updatedAt: new Date().toISOString(),
      },
    });

    // Backend semantics: `next` is present only when more entries remain.
    const first = await client.call("audit.list", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      limit: 1,
    });
    expect(first.entries).toHaveLength(1);
    expect(first.entries[0]!.category).toBeTruthy();
    expect(first.entries[0]!.summary).toBeTruthy();
    expect(first.next).toBeTruthy();

    const second = await client.call("audit.list", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      after: first.next,
      limit: 50,
    });
    expect(second.entries.length).toBeGreaterThanOrEqual(1);
    const firstIds = new Set(first.entries.map((entry) => entry.auditId));
    expect(second.entries.every((entry) => !firstIds.has(entry.auditId))).toBe(true);

    // Data browsing against the real Project tree.
    const { entries } = await client.call("project.files.list", { projectId: project.projectId });
    expect(entries.some((entry) => entry.type === "directory" && entry.name === "experiments")).toBe(true);
    const notebookPath = experiment.mainNotebook;
    const { file } = await client.call("project.files.read", { projectId: project.projectId, relativePath: notebookPath });
    expect(file.content).toContain("cells");
    expect(file.sha256).toBeTruthy();
  });

  it("AUD-INT-EOF: exactly one matching entry yields no fake cursor", async () => {
    // A freshly created tutorial Experiment has exactly one audit entry;
    // at EOF the backend must return next: undefined, never a fake cursor.
    const tutorialPath = join(root, "tutorial-eof");
    const { experiment } = await client.call("tutorial.create", { path: tutorialPath });
    const { project } = await client.call("project.open", { path: tutorialPath });

    const page = await client.call("audit.list", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      limit: 1,
    });
    expect(page.entries).toHaveLength(1);
    expect(page.next).toBeUndefined();
  });

  it("AUD-INT-RAW: captures, lists, and pages redacted component logs through the real adapter", async () => {
    const tutorialPath = join(root, "tutorial-raw-logs");
    const { project, experiment } = await client.call("tutorial.create", { path: tutorialPath });
    const { session } = await client.call("experiment.start", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    client.setSessionContext(session.sessionId);
    await client.call("prompt", { text: "read the simulated field" });

    const { logs } = await client.call("rawLog.list", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
    });
    expect(logs).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "agent", recordCount: 4 }),
      expect.objectContaining({ source: "instrmcp", recordCount: 2 }),
      expect.objectContaining({ source: "jupyter" }),
    ]));

    const agentLog = await client.call("rawLog.read", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      source: "agent",
    });
    expect(agentLog.records.map((record) => record.event)).toEqual([
      "agent.turn.started",
      "agent.tool.started",
      "agent.tool.completed",
      "agent.turn.completed",
    ]);
    expect(agentLog.records.every((record) => record.sessionId === session.sessionId)).toBe(true);
    const serializedAgentLog = JSON.stringify(agentLog.records);
    expect(serializedAgentLog).not.toContain("sk-hidden-input");
    expect(serializedAgentLog).not.toContain("hidden-output");
    expect(serializedAgentLog).toContain("[REDACTED]");

    const first = await client.call("rawLog.read", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      source: "agent",
      limit: 1,
    });
    expect(first.records).toHaveLength(1);
    expect(first.records[0]).toMatchObject({
      event: "agent.turn.started",
      sessionId: session.sessionId,
    });
    expect(first.next).toBe(first.records[0]!.recordId);

    const second = await client.call("rawLog.read", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      source: "agent",
      after: first.next,
      limit: 1,
    });
    expect(second.records).toHaveLength(1);
    expect(second.records[0]).toMatchObject({
      event: "agent.tool.started",
      payload: { input: { apiKey: "[REDACTED]" } },
    });
    expect(second.next).toBe(second.records[0]!.recordId);

    const instrMcp = await client.call("rawLog.read", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      source: "instrmcp",
    });
    expect(instrMcp.records.map((record) => record.event)).toEqual([
      "agent.tool.started",
      "agent.tool.completed",
    ]);
    expect(JSON.stringify(instrMcp.records)).not.toMatch(/sk-hidden-input|hidden-output/);

    await expect(client.call("rawLog.list", {
      projectId: project.projectId,
      experimentId: "other-experiment",
    })).rejects.toMatchObject({ name: "DesktopRequestError" });
  });

  it("AST-INT: assistant draft → stage → review → preview → commit → revision discovery → promote, all through the real adapter", async () => {
    // The preview/promote path fingerprints and statically revalidates through
    // the SELECTED Python runtime (real QCoDeS schema validation). Mirror the
    // backend tests' environment requirement through real adapter RPCs.
    const { environments } = await client.call("runtime.environment.list", {});
    const ready = environments.find((environment) => environment.status === "ready");
    expect(ready, "AST-INT requires a ready Python environment with QCoDeS (backend tests use anaconda3/envs/instrMCPdev)").toBeTruthy();
    const selected = await client.call("runtime.environment.select", { kind: ready!.kind, path: ready!.path });
    expect(selected.environment.status).toBe("ready");

    // 1. Draft.
    const saved = await client.call("station.assistant.draft.save", { name: "AST-INT Station" });
    const draft = saved.draft;
    expect(draft.revision).toBe(1);

    // 2. Stage a driver (real AST scan in an isolated Python process; no execution).
    const source = [
      "from qcodes.instrument import Instrument",
      "class AstIntDriver(Instrument):",
      "    def __init__(self, name, address=None, timeout=1):",
      "        super().__init__(name)",
      "        self.add_parameter('voltage')",
      "",
    ].join("\n");
    const staged = await client.call("station.assistant.driver.attachment.stage", {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      target: { kind: "add" },
      sourceOrigin: "imported",
      sourceFileName: "ast_int_driver.py",
      source,
      moduleName: "ast_int_driver",
      className: "AstIntDriver",
      dependencies: [],
      evidence: { manufacturer: "Example Instruments", model: "D-INT", transport: "visa" },
    });
    expect(staged.draft.revision).toBe(2);
    expect(staged.driver.staticScanPolicyRevision).toBe("qdevbot.driver-static-scan/2");
    expect(staged.attachment.reviewStatus).toBe("missing");

    // 3. Real attachment list supplies the exact review hashes.
    const listed = await client.call("station.assistant.driver.attachment.list", { draftId: draft.draftId });
    expect(listed.attachments).toHaveLength(1);
    const { attachment, driver } = listed.attachments[0]!;
    expect(driver.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(driver.reviewedDigest).toMatch(/^[a-f0-9]{64}$/);

    // 4. Attachment-owned review confirmation.
    const reviewed = await client.call("station.assistant.driver.review.confirm", {
      draftId: draft.draftId,
      expectedRevision: staged.draft.revision,
      attachmentId: attachment.attachmentId,
      driverRevisionId: driver.driverRevisionId,
      sourceSha256: driver.sourceSha256,
      reviewedDigest: driver.reviewedDigest,
      policyRevision: "qdevbot.driver-review/1",
      confirmed: true,
    });
    expect(reviewed.draft.revision).toBe(3);
    expect(reviewed.draft.driverAttachments[0]!.reviewStatus).toBe("confirmed");
    expect(reviewed.draft.driverAttachments[0]!.driverReview?.schemaVersion).toBe("qdevbot.driver-review/2");

    // 5. Preview a one-instrument structured model (token + honest readiness).
    const model = {
      schemaVersion: "qdevbot.station-yaml-builder/1" as const,
      instruments: [
        {
          name: "meter",
          driverRevisionId: driver.driverRevisionId,
          address: "USB0::1::INSTR",
          init: [{ name: "timeout", value: { kind: "number" as const, value: 2 } }],
          parameters: [{ path: "voltage", label: "Voltage", unit: "V" }],
        },
      ],
    };
    const { candidate } = await client.call("station.assistant.candidate.save", {
      draftId: draft.draftId,
      expectedDraftRevision: reviewed.draft.revision,
      expectedCandidateRevision: null,
      model,
      controlDescriptor: null,
    });
    expect(candidate.draftRevision).toBe(reviewed.draft.revision);
    const { preview } = await client.call("station.assistant.profile.preview", {
      draftId: draft.draftId,
      expectedRevision: reviewed.draft.revision,
    });
    expect(
      preview.issues.filter((issue) => issue.severity === "error"),
      JSON.stringify(preview.issues, null, 2),
    ).toEqual([]);
    expect(preview.validationToken).toMatch(/^qdstp1_[A-Za-z0-9_-]{43}$/);
    expect(preview.proposedStationRevisionId).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.readiness).toEqual({
      importable: true,
      driverVerification: "reviewed-static-only",
      runtimeDriverVerified: false,
      controlReady: false,
      controlReadiness: "missing-safety",
    });
    expect(preview.stationYaml).toContain("ast_int_driver.AstIntDriver");

    // 6. Commit the immutable revision.
    const { revision } = await client.call("station.assistant.revision.commit", {
      draftId: draft.draftId,
      expectedRevision: reviewed.draft.revision,
      validationToken: preview.validationToken!,
    });
    expect(revision.stationRevisionId).toBe(preview.proposedStationRevisionId);
    expect(revision.stationRevisionId).toMatch(/^[a-f0-9]{64}$/);
    expect(revision.stationYamlSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(revision.normalizedModelSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(revision.runtimeFingerprintHash).toMatch(/^[a-f0-9]{64}$/);
    expect(revision.qcodesVersion).toBeTruthy();
    expect(revision.controlReadiness).toBe("missing-safety");
    expect(revision.driverBindings[0]).toMatchObject({
      moduleName: "ast_int_driver",
      className: "AstIntDriver",
      driverRevisionId: driver.driverRevisionId,
    });
    expect(revision.executionEvidence.userDriverCodeExecuted).toBe(false);

    // 7. Per-draft audit trail exists and is ordered.
    const { entries } = await client.call("station.assistant.audit.list", { draftId: draft.draftId });
    expect(entries.map((entry) => entry.action)).toEqual([
      "draft.created",
      "driver.staged",
      "driver.review.confirmed",
    ]);

    // 8. Revision discovery: list + get (restart-safe, adapter-owned).
    const { revisions } = await client.call("station.revision.list", {});
    expect(revisions.map((candidate) => candidate.stationRevisionId)).toContain(revision.stationRevisionId);
    const fetched = await client.call("station.revision.get", { stationRevisionId: revision.stationRevisionId });
    expect(fetched.revision.stationRevisionId).toBe(revision.stationRevisionId);

    // 9. Promote into the Station Library (static revalidation, no driver execution).
    const promoted = await client.call("station.revision.promote", { stationRevisionId: revision.stationRevisionId });
    expect(promoted.station.stationId).toBe(`qdst_${revision.stationRevisionId}`);
    expect(promoted.promotion.schemaVersion).toBe("qdevbot.station-promotion/1");
    expect(promoted.promotion.controlReadiness).not.toBe("ready");
    expect(promoted.promotion.userDriverCodeExecuted).toBe(false);
    expect(promoted.promotion.runtimeFingerprintHash).toBe(revision.runtimeFingerprintHash);

    // 10. The Library lists the promoted Station with unprobed drivers.
    const { stations } = await client.call("station.list", {});
    const libraryEntry = stations.find((station) => station.stationId === promoted.station.stationId);
    expect(libraryEntry).toBeTruthy();
    expect(libraryEntry!.controlReadiness).not.toBe("ready");
    expect(libraryEntry!.stationRevisionId).toBe(revision.stationRevisionId);
    expect(libraryEntry!.drivers).toHaveLength(1);
    expect(libraryEntry!.drivers![0]).toMatchObject({
      moduleName: "ast_int_driver",
      className: "AstIntDriver",
      probeStatus: "not-run",
    });
  }, 180_000);

  it("AST-INT-2: capability.inspect → review.confirm through the real adapter and the real macOS sandbox", async () => {
    // Same environment requirement as AST-INT: a ready QCoDeS Python runtime
    // (the capability service runs the real seatbelt sandbox worker).
    const { environments } = await client.call("runtime.environment.list", {});
    const ready = environments.find((environment) => environment.status === "ready");
    expect(ready, "AST-INT-2 requires a ready Python environment with QCoDeS").toBeTruthy();
    await client.call("runtime.environment.select", { kind: ready!.kind, path: ready!.path });

    const saved = await client.call("station.assistant.draft.save", { name: "AST-INT-2 Station" });
    const draft = saved.draft;
    const source = [
      "from qcodes.instrument import Instrument",
      "class AstInt2Driver(Instrument):",
      "    def __init__(self, name, address=None, timeout=1):",
      "        super().__init__(name)",
      "        self.add_parameter('voltage')",
      "",
    ].join("\n");
    const staged = await client.call("station.assistant.driver.attachment.stage", {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      target: { kind: "add" },
      sourceOrigin: "imported",
      sourceFileName: "ast_int2_driver.py",
      source,
      moduleName: "ast_int2_driver",
      className: "AstInt2Driver",
      dependencies: [],
      evidence: { manufacturer: "Example Instruments", model: "D-INT-2", transport: "visa" },
    });
    const { attachments } = await client.call("station.assistant.driver.attachment.list", { draftId: draft.draftId });
    const { attachment, driver } = attachments[0]!;
    const reviewed = await client.call("station.assistant.driver.review.confirm", {
      draftId: draft.draftId,
      expectedRevision: staged.draft.revision,
      attachmentId: attachment.attachmentId,
      driverRevisionId: driver.driverRevisionId,
      sourceSha256: driver.sourceSha256,
      reviewedDigest: driver.reviewedDigest,
      policyRevision: "qdevbot.driver-review/1",
      confirmed: true,
    });

    // Real sandboxed observation of the exact instrument binding.
    const model = {
      schemaVersion: "qdevbot.station-yaml-builder/1" as const,
      instruments: [
        {
          name: "meter",
          driverRevisionId: driver.driverRevisionId,
          address: "USB0::1::INSTR",
          init: [{ name: "timeout", value: { kind: "number" as const, value: 2 } }],
          parameters: [{ path: "voltage", label: "Voltage", unit: "V" }],
        },
      ],
    };
    const { inventory } = await client.call("station.assistant.driver.capability.inspect", {
      draftId: draft.draftId,
      expectedRevision: reviewed.draft.revision,
      model,
      instrumentName: "meter",
    });
    expect(inventory.issues, JSON.stringify(inventory, null, 2)).toEqual([]);
    expect(inventory.schemaVersion).toBe("qdevbot.station-driver-capability/1");
    expect(inventory.observationStatus).toBe("observed");
    expect(inventory.sandbox.attested).toBe(true);
    expect(inventory.instrumentName).toBe("meter");
    expect(inventory.runtimeVerified).toBe(false);
    expect(inventory.trustedInventoryCompletion).toBe(false);
    expect(inventory.complete).toBe(false);
    expect(inventory.externalIoAllowed).toBe(false);
    expect(inventory.allowedParameterPaths).toEqual([]);
    expect(inventory.attempts).toEqual([]);
    expect(inventory.truncation).toBeNull();
    expect(inventory.suggestedParameterPaths).toContain("voltage");
    expect(inventory.parameters.map((parameter) => parameter.path)).toContain("voltage");

    // Fail-closed confirm: a wrong list hash is refused verbatim.
    const sortedSuggested = [...inventory.suggestedParameterPaths].sort();
    await expect(
      client.call("station.assistant.driver.capability.review.confirm", {
        expectedInventoryId: inventory.inventoryId,
        expectedSuggestedParameterPathsSha256: createHash("sha256").update('["wrong"]').digest("hex"),
        confirmed: true,
      }),
    ).rejects.toThrow("Observed parameter list changed before review.");

    const { review } = await client.call("station.assistant.driver.capability.review.confirm", {
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: createHash("sha256")
        .update(JSON.stringify(sortedSuggested), "utf8")
        .digest("hex"),
      confirmed: true,
    });
    expect(review.schemaVersion).toBe("qdevbot.station-driver-capability-review/1");
    expect(review.confirmed).toBe(true);
    expect(review.inventoryId).toBe(inventory.inventoryId);
    expect(review.allowedParameterPaths).toEqual(sortedSuggested);
    expect(review.reviewedParameterPathsSha256).toBe(
      createHash("sha256").update(JSON.stringify(sortedSuggested), "utf8").digest("hex"),
    );
  }, 180_000);
});
