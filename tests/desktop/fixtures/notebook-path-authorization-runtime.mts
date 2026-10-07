import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DesktopDeviceWriteLedgerRecord } from "../../../src/desktop/device-write-broker.js";
import { LocalDesktopRuntimeDriver } from "../../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../../src/desktop/project-store.js";
import { DesktopStationRegistry } from "../../../src/desktop/station-registry.js";
import { simulatedStationControlDescriptor } from "../../../src/desktop/simulated-station-provider.js";
import { InstrMCPAdapter } from "../../../src/mcp/instrmcp-adapter.js";
import { RuntimeActiveCellComm } from "./runtime-active-cell-comm.mjs";
import { suitePython } from "../suite-python.js";

const PYTHON = suitePython();

async function bounded<T>(promise: Promise<T>, label: string, timeoutMs = 30_000): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error(`${label} exceeded ${timeoutMs}ms.`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function ledger(path: string): DesktopDeviceWriteLedgerRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord);
}

function mcpJson(result: unknown): Record<string, unknown> {
  assert.ok(result && typeof result === "object" && !Array.isArray(result));
  const content = (result as { content?: unknown }).content;
  assert.ok(Array.isArray(content));
  const text = content.find((block): block is { type: "text"; text: string } => (
    Boolean(block)
    && typeof block === "object"
    && (block as { type?: unknown }).type === "text"
    && typeof (block as { text?: unknown }).text === "string"
  ));
  assert.ok(text, "InstrMCP must return real MCP TextContent");
  const parsed = JSON.parse(text.text) as unknown;
  assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed));
  return parsed as Record<string, unknown>;
}

async function readActiveCell(
  client: InstrMCPAdapter,
  expectedPath: string | undefined,
  requireCell: boolean,
  label: string,
): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  let last: Record<string, unknown> = {};
  while (Date.now() - startedAt < 5_000) {
    last = mcpJson(await client.callUnfiltered("notebook_read_active_cell", {
      fresh_ms: 2_000,
      detailed: true,
    }));
    const pathMatches = expectedPath === undefined
      ? !Object.hasOwn(last, "notebook_path")
      : last.notebook_path === expectedPath;
    if (pathMatches && (!requireCell || (
      typeof last.cell_type === "string"
      && Number.isInteger(last.cell_index)
      && typeof last.cell_content === "string"
    ))) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${label} did not reach the real InstrMCP boundary: ${JSON.stringify(last)}`);
}

async function assertRejectedWithoutAuthorization(
  driver: LocalDesktopRuntimeDriver,
  kernelId: string,
  snapshotId: string,
  source: string,
  label: string,
): Promise<void> {
  const broker = driver.getDeviceWriteBroker();
  const lease = broker.acquireNormalWriteLease(source);
  const statePath = `${broker.ledgerPath}.state.json`;
  const brokerMutationEvents: Array<{ eventType: string; path: string }> = [];
  const observedPaths = new Set<string>();
  const brokerWatcher = watch(dirname(broker.ledgerPath), { persistent: false }, (eventType, filename) => {
    if (filename === null) return;
    const path = resolve(dirname(broker.ledgerPath), filename.toString());
    observedPaths.add(path);
    if (path === resolve(broker.ledgerPath) || path === resolve(statePath)) {
      brokerMutationEvents.push({ eventType, path });
    }
  });
  try {
    const watchSignalPath = join(dirname(broker.ledgerPath), `.notebook-path-watch-${randomUUID()}`);
    writeFileSync(watchSignalPath, "watch barrier", { mode: 0o600 });
    const watchDeadline = Date.now() + 2_000;
    while (!observedPaths.has(resolve(watchSignalPath))) {
      if (Date.now() >= watchDeadline) throw new Error(`${label} broker watcher did not observe its synchronization signal`);
      // macOS can arm a newly-created directory watcher after the first write.
      // Keep the same unrelated sentinel alive and update it until the public
      // watcher proves it is observing; broker ledger/state bytes stay untouched.
      await new Promise<void>((resolveTurn) => setTimeout(resolveTurn, 25));
      writeFileSync(watchSignalPath, `watch barrier ${Date.now()}`, { mode: 0o600 });
    }
    rmSync(watchSignalPath);
    for (let turn = 0; turn < 16; turn += 1) await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    brokerMutationEvents.length = 0;
    const ledgerStart = ledger(broker.ledgerPath).length;
    const ledgerBefore = readFileSync(broker.ledgerPath);
    const stateBefore = readFileSync(statePath);
    const outcome = await driver.waitForControlFrontend(kernelId, snapshotId, 15_000).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({
        status: "rejected" as const,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    assert.equal(outcome.status, "rejected", `${label} must reject public frontend readiness`);
    if (outcome.status === "rejected") assert.match(outcome.error, /frontend|attest|notebook|path|timed out/i);
    assert.equal(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized, false);
    assert.equal(
      ledger(broker.ledgerPath).slice(ledgerStart).some((entry) => entry.kind === "normal-writes-authorized"),
      false,
      `${label} must produce zero transient true authorization ledger transitions`,
    );
    for (let turn = 0; turn < 32; turn += 1) {
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    }
    assert.deepEqual(brokerMutationEvents, [], `${label} must produce zero synchronous/transient broker ledger/state events`);
    assert.deepEqual(readFileSync(broker.ledgerPath), ledgerBefore, `${label} must preserve exact broker ledger bytes`);
    assert.deepEqual(readFileSync(statePath), stateBefore, `${label} must preserve exact broker state bytes`);
    let callbacks = 0;
    await assert.rejects(
      lease.dispatch(async () => { callbacks += 1; }),
      /authoriz|frontend|stale|fenc|blocked/i,
    );
    assert.equal(callbacks, 0, `${label} lease callback must never execute`);
    assert.equal(
      ledger(broker.ledgerPath).slice(ledgerStart).some((entry) => entry.kind === "normal-write-accepted"),
      false,
    );
    for (let turn = 0; turn < 32; turn += 1) {
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    }
  } finally {
    brokerWatcher.close();
  }
}

async function run(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-notebook-path-runtime-"));
  const projectPath = join(root, "project");
  const runtimeRoot = join(root, "runtime");
  const store = DesktopProjectStore.create(projectPath, "Notebook path authorization runtime");
  const registry = new DesktopStationRegistry(join(root, "stations"));
  const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
  const experiment = store.createExperiment({ name: "Bound notebook", stationId: station.stationId });
  const driver = new LocalDesktopRuntimeDriver({ pythonPath: PYTHON, runtimeRoot, startTimeoutMs: 60_000 });
  const snapshot = registry.snapshot(projectPath, station.stationId, driver.getRuntimeIdentity());
  store.freezeExperimentStation(experiment.experimentId, snapshot.snapshotId);
  const session = store.createSession({
    experimentId: experiment.experimentId,
    kernelMode: "control",
    model: "gpt-5.6-terra",
    profile: "measurement",
  });
  let kernelId: string | null = null;
  let client: InstrMCPAdapter | null = null;
  let comm: RuntimeActiveCellComm | null = null;
  let phase = "real runtime startup";

  try {
    const jupyter = await bounded(driver.startProjectServer(projectPath), "real Project Jupyter startup", 75_000);
    const control = await bounded(driver.startKernel(
      projectPath,
      experiment.experimentId,
      "control",
      snapshot.snapshotId,
      {
        projectId: store.getProject().projectId,
        experimentId: experiment.experimentId,
        sessionId: session.sessionId,
        stationSnapshotId: snapshot.snapshotId,
      },
    ), "real control kernel startup", 75_000);
    kernelId = control.kernelId;
    const endpoint = await bounded(driver.bindInstrMcp(control.kernelId, snapshot.snapshotId), "public InstrMCP binding", 30_000);
    client = new InstrMCPAdapter({ url: endpoint.url }, { ignoreConfiguredDisabledTools: true });
    await bounded(client.connect({ discoverInstruments: false }), "independent InstrMCP observer", 15_000);
    comm = await RuntimeActiveCellComm.connect(jupyter.url, control.kernelId);
    const broker = driver.getDeviceWriteBroker();

    phase = "missing notebook_path with no active-cell Comm";
    const missingSnapshot = await readActiveCell(client, undefined, false, "missing active-cell path");
    assert.equal(Object.hasOwn(missingSnapshot, "notebook_path"), false);
    await assertRejectedWithoutAuthorization(
      driver,
      control.kernelId,
      snapshot.snapshotId,
      "runtime-notebook-path-missing",
      "missing notebook_path",
    );

    phase = "wrong notebook_path through public active-cell Comm";
    const wrongPath = "notebooks/not-the-bound-control.ipynb";
    comm.openActiveCell(control.kernelId, { notebookPath: wrongPath });
    const wrongSnapshot = await readActiveCell(client, wrongPath, true, "wrong active-cell path");
    assert.equal(wrongSnapshot.notebook_path, wrongPath);
    await assertRejectedWithoutAuthorization(
      driver,
      control.kernelId,
      snapshot.snapshotId,
      "runtime-notebook-path-wrong",
      "wrong notebook_path",
    );

    phase = "exact notebook_path public authorization and lease commit";
    comm.sendActiveCellSnapshot({ notebookPath: experiment.mainNotebook });
    const exactSnapshot = await readActiveCell(client, experiment.mainNotebook, true, "exact active-cell path");
    assert.equal(exactSnapshot.notebook_path, experiment.mainNotebook);
    const exactLedgerStart = ledger(broker.ledgerPath).length;
    assert.equal(
      await bounded(
        driver.waitForControlFrontend(control.kernelId, snapshot.snapshotId),
        "exact notebook-path frontend readiness",
        10_000,
      ),
      "attested",
    );
    assert.equal(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized, true);
    let exactCallbacks = 0;
    const exactLease = broker.acquireNormalWriteLease("runtime-notebook-path-exact");
    assert.equal(await exactLease.dispatch(async () => {
      exactCallbacks += 1;
      return "committed-once";
    }), "committed-once");
    assert.equal(exactCallbacks, 1);
    const exactLedger = ledger(broker.ledgerPath).slice(exactLedgerStart);
    assert.equal(exactLedger.filter((entry) => entry.kind === "normal-writes-authorized").length, 1);
    assert.equal(exactLedger.filter((entry) => (
      entry.kind === "normal-write-accepted" && entry.source === "runtime-notebook-path-exact"
    )).length, 1);
  } catch (error) {
    throw new Error(`Notebook-path runtime fixture failed during ${phase}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  } finally {
    comm?.close();
    await client?.disconnect().catch(() => {});
    if (kernelId) await driver.stopKernel(kernelId).catch(() => {});
    await driver.stopProjectServer().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}

await run();
