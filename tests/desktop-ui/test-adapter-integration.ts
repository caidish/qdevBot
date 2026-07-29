/**
 * Integration test: the webview's real DesktopClient + in-process transport
 * running against the backend's REAL DesktopAdapter with a fake Agent bridge
 * (no LLM). This is the anti-mock guarantee: the same client calls that the
 * UI makes are exercised against real backend behavior — project store,
 * recents, station registry, config service, and harness slash completion.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
      payload: { toolCallId: "fake-tool-1", name: "read_station", input: { keys: ["field"] } },
    });
    this.publish({
      eventType: "agent.tool.completed",
      payload: { toolCallId: "fake-tool-1", name: "read_station", output: { field_T: 0 }, isError: false },
    });
    this.publish({ eventType: "agent.turn.completed", payload: { usage: { totalTokens: 10 } } });
  }

  async abort(): Promise<void> {
    this.aborted = true;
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
  let baselineJupyterPids: Set<string>;

  const qdevbotJupyterPids = (): Set<string> => new Set(
    execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.includes("jupyter-lab --no-browser --config=") && line.includes("/.qdevbot/runtime/desktop/"))
      .map((line) => line.trim().split(/\s+/, 1)[0]!)
      .filter(Boolean),
  );

  beforeEach(() => {
    baselineJupyterPids = qdevbotJupyterPids();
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
    expect([...qdevbotJupyterPids()].filter((pid) => !baselineJupyterPids.has(pid))).toEqual([]);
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
    expect(imported.station.controlReadiness).toBe("missing-safety");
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
});
