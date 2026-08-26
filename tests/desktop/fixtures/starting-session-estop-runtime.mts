import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DesktopDeviceWriteLedgerRecord } from "../../../src/desktop/device-write-broker.js";
import type { DesktopLifecycleEvent } from "../../../src/desktop/contract.js";
import { DesktopLifecycleSupervisor } from "../../../src/desktop/lifecycle-supervisor.js";
import { LocalDesktopRuntimeDriver } from "../../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../../src/desktop/project-store.js";
import { DesktopStationRegistry } from "../../../src/desktop/station-registry.js";
import { simulatedStationControlDescriptor } from "../../../src/desktop/simulated-station-provider.js";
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
  return readFileSync(path, "utf8").toString().trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord);
}

function sessionStatus(store: DesktopProjectStore, experimentId: string, sessionId: string): string | undefined {
  return store.getProject().experiments.find((entry) => entry.experimentId === experimentId)
    ?.sessions.find((entry) => entry.sessionId === sessionId)?.status;
}

async function run(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-starting-session-estop-"));
  const projectPath = join(root, "project");
  const runtimeRoot = join(root, "runtime");
  const store = DesktopProjectStore.create(projectPath, "Starting Session E-stop runtime");
  const registry = new DesktopStationRegistry(join(root, "stations"));
  const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
  const experiment = store.createExperiment({ name: "Starting control", stationId: station.stationId });
  const driver = new LocalDesktopRuntimeDriver({ pythonPath: PYTHON, runtimeRoot, startTimeoutMs: 20_000 });
  const snapshot = registry.snapshot(projectPath, station.stationId, driver.getRuntimeIdentity());
  store.freezeExperimentStation(experiment.experimentId, snapshot.snapshotId);

  const events: DesktopLifecycleEvent[] = [];
  let resolveRequired: ((event: DesktopLifecycleEvent) => void) | undefined;
  const requiredEvent = new Promise<DesktopLifecycleEvent>((resolveEvent) => { resolveRequired = resolveEvent; });
  const lifecycle = new DesktopLifecycleSupervisor(store, driver, (event) => {
    events.push(structuredClone(event));
    if (event.eventType === "experiment.control.frontend.required") resolveRequired?.(event);
  });

  const updateJournal: Array<{ sessionId: string; requestedStatus: unknown; before: unknown; after: unknown }> = [];
  const originalUpdateSession = DesktopProjectStore.prototype.updateSession;
  DesktopProjectStore.prototype.updateSession = function observedUpdateSession(sessionId, update) {
    const before = this.getProject().experiments.flatMap((entry) => entry.sessions)
      .find((entry) => entry.sessionId === sessionId)?.status;
    const result = originalUpdateSession.call(this, sessionId, update);
    updateJournal.push({ sessionId, requestedStatus: update.status, before, after: result.status });
    return result;
  };

  const originalFetch = globalThis.fetch;
  let providerDispatchCount = 0;
  let cleanupDispatchCount = 0;
  const cleanupUrls: string[] = [];
  let activeCellPollCount = 0;
  let resolveProviderEntered: (() => void) | undefined;
  let resolveCleanupEntered: (() => void) | undefined;
  let releaseProvider: (() => void) | undefined;
  let releaseCleanup: (() => void) | undefined;
  const providerEntered = new Promise<void>((resolveEntered) => { resolveProviderEntered = resolveEntered; });
  const cleanupEntered = new Promise<void>((resolveEntered) => { resolveCleanupEntered = resolveEntered; });
  const providerMayReturn = new Promise<void>((resolveRelease) => { releaseProvider = resolveRelease; });
  const cleanupMayReturn = new Promise<void>((resolveRelease) => { releaseCleanup = resolveRelease; });
  let comm: RuntimeActiveCellComm | null = null;
  let kernelId: string | null = null;

  try {
    await bounded(lifecycle.openProject(), "real Project Jupyter startup", 45_000);
    const startOutcomePromise = lifecycle.startExperiment({
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      profile: "measurement",
    }).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    const required = await bounded(requiredEvent, "real control frontend-required event", 45_000);
    assert.equal(required.eventType, "experiment.control.frontend.required");
    assert.equal(typeof required.sessionId, "string");
    const payload = required.payload as {
      controlKernelId?: unknown;
      jupyterLabUrl?: unknown;
      notebookPath?: unknown;
    };
    assert.equal(typeof payload.controlKernelId, "string");
    assert.equal(typeof payload.jupyterLabUrl, "string");
    assert.equal(payload.notebookPath, experiment.mainNotebook);
    kernelId = payload.controlKernelId as string;
    const sessionId = required.sessionId!;
    assert.equal(sessionStatus(store, experiment.experimentId, sessionId), "starting");

    comm = await RuntimeActiveCellComm.connect(payload.jupyterLabUrl as string, kernelId);
    const broker = driver.getDeviceWriteBroker();
    const preRevokeLease = broker.acquireNormalWriteLease("starting-session-pre-revoke");

    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? (typeof input === "string" || input instanceof URL ? "GET" : input.method);
      if (url.endsWith("/v1/safety/abort")) {
        providerDispatchCount += 1;
        resolveProviderEntered?.();
        await providerMayReturn;
      }
      if (method === "DELETE" && /\/api\/sessions\/[^/]+(?:\?|$)/.test(url)) {
        cleanupDispatchCount += 1;
        cleanupUrls.push(url);
        resolveCleanupEntered?.();
        await cleanupMayReturn;
      }
      if (url.endsWith("/mcp") && typeof init?.body === "string" && /notebook_read_active_cell/.test(init.body)) {
        activeCellPollCount += 1;
      }
      return await originalFetch(input, init);
    };

    const emergencyOutcomePromise = lifecycle.emergencyStop(
      experiment.experimentId,
      "starting Session late-attestation proof",
    ).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await bounded(providerEntered, "public provider abort barrier", 15_000);
    assert.equal(providerDispatchCount, 1);
    assert.equal(cleanupDispatchCount, 0, "kernel cleanup cannot begin while provider abort is pending");
    assert.equal(sessionStatus(store, experiment.experimentId, sessionId), "starting");
    assert.equal(driver.getDeviceWriteBrokerStatus().writesRevoked, true);
    assert.equal(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized, false);

    const ledgerPath = broker.ledgerPath;
    const statePath = `${ledgerPath}.state.json`;
    const ledgerBeforeLate = readFileSync(ledgerPath);
    const stateBeforeLate = readFileSync(statePath);
    const lateLedgerStart = ledger(ledgerPath).length;
    const mutationEvents: Array<{ eventType: string; path: string }> = [];
    const mutationWatcher = watch(dirname(ledgerPath), { persistent: false }, (eventType, filename) => {
      if (filename === null) return;
      const path = resolve(dirname(ledgerPath), filename.toString());
      if (path === resolve(ledgerPath) || path === resolve(statePath)) mutationEvents.push({ eventType, path });
    });
    const pollStart = activeCellPollCount;
    try {
      comm.openActiveCell(kernelId, { notebookPath: experiment.mainNotebook });
      const pollDeadline = Date.now() + 5_000;
      while (activeCellPollCount === pollStart && Date.now() < pollDeadline) {
        await new Promise((resolveTurn) => setTimeout(resolveTurn, 10));
      }
      assert.ok(activeCellPollCount > pollStart, "the production start caller must poll exact active-cell state after late Comm proof");
      for (let turn = 0; turn < 32; turn += 1) await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    } finally {
      mutationWatcher.close();
    }
    assert.equal(providerDispatchCount, 1);
    assert.equal(cleanupDispatchCount, 0);
    assert.equal(sessionStatus(store, experiment.experimentId, sessionId), "starting");
    assert.equal(driver.getDeviceWriteBrokerStatus().writesRevoked, true);
    assert.equal(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized, false);
    assert.deepEqual(mutationEvents, [], "late exact frontend proof must produce zero broker ledger/state events");
    assert.deepEqual(readFileSync(ledgerPath), ledgerBeforeLate);
    assert.deepEqual(readFileSync(statePath), stateBeforeLate);
    assert.equal(ledger(ledgerPath).slice(lateLedgerStart).some((entry) => entry.kind === "normal-writes-authorized"), false);

    let leaseCallbacks = 0;
    await assert.rejects(
      preRevokeLease.dispatch(async () => { leaseCallbacks += 1; }),
      /revok|fenc|stale|authoriz|emergency/i,
    );
    assert.equal(leaseCallbacks, 0);
    assert.equal(ledger(ledgerPath).slice(lateLedgerStart).some((entry) => entry.kind === "normal-write-accepted"), false);

    releaseProvider?.();
    await bounded(cleanupEntered, "exact real Jupyter Session DELETE barrier", 15_000);
    assert.equal(providerDispatchCount, 1);
    assert.equal(cleanupDispatchCount, 1);
    const publicJupyterUrl = new URL(payload.jupyterLabUrl as string);
    assert.equal(cleanupUrls.length, 1);
    const cleanupUrl = new URL(cleanupUrls[0]!);
    assert.equal(cleanupUrl.protocol, publicJupyterUrl.protocol);
    assert.equal(cleanupUrl.port, publicJupyterUrl.port);
    assert.ok(new Set(["127.0.0.1", "localhost"]).has(cleanupUrl.hostname));
    assert.ok(new Set(["127.0.0.1", "localhost"]).has(publicJupyterUrl.hostname));
    assert.match(cleanupUrl.pathname, /^\/api\/sessions\/[^/]+$/);
    assert.equal(sessionStatus(store, experiment.experimentId, sessionId), "starting");
    assert.equal(updateJournal.filter((entry) => entry.sessionId === sessionId).length, 0);
    assert.equal(driver.getDeviceWriteBrokerStatus().writesRevoked, true);
    assert.equal(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized, false);
    assert.equal(
      ledger(ledgerPath).slice(lateLedgerStart).some((entry) => (
        entry.kind === "normal-writes-authorized" || entry.kind === "normal-write-accepted"
      )),
      false,
    );
    const beforeCleanupRelease = await Promise.race([
      emergencyOutcomePromise,
      new Promise<{ status: "pending" }>((resolvePending) => setTimeout(() => resolvePending({ status: "pending" }), 50)),
    ]);
    assert.deepEqual(beforeCleanupRelease, { status: "pending" });

    releaseCleanup?.();
    const [startOutcome, emergencyOutcome] = await Promise.all([
      bounded(startOutcomePromise, "cancelled real startExperiment", 20_000),
      bounded(emergencyOutcomePromise, "real starting-Session E-stop", 20_000),
    ]);
    for (let turn = 0; turn < 32; turn += 1) {
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    }
    assert.equal(startOutcome.status, "rejected");
    if (startOutcome.status === "rejected") assert.match(startOutcome.error, /stopp|cancel|emergency|frontend|attest/i);
    assert.equal(emergencyOutcome.status, "fulfilled");
    assert.equal(providerDispatchCount, 1);
    assert.equal(cleanupDispatchCount, 1);
    assert.equal(sessionStatus(store, experiment.experimentId, sessionId), "stopped");
    assert.deepEqual(
      updateJournal.filter((entry) => entry.sessionId === sessionId),
      [{ sessionId, requestedStatus: "stopped", before: "starting", after: "stopped" }],
      "the persisted Session must have exactly one legal starting-to-stopped terminal update",
    );
    assert.equal(events.filter((event) => event.eventType === "experiment.stopped" && event.sessionId === sessionId).length, 1);
    assert.equal(events.filter((event) => event.eventType === "experiment.control.frontend.required" && event.sessionId === sessionId).length, 1);
    assert.equal(ledger(ledgerPath).slice(lateLedgerStart).some((entry) => entry.kind === "normal-writes-authorized"), false);
    assert.equal(driver.getDeviceWriteBrokerStatus().writesRevoked, true);
    assert.equal(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized, false);
  } finally {
    releaseProvider?.();
    releaseCleanup?.();
    globalThis.fetch = originalFetch;
    DesktopProjectStore.prototype.updateSession = originalUpdateSession;
    comm?.close();
    if (kernelId) await driver.stopKernel(kernelId).catch(() => undefined);
    await driver.stopProjectServer().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
}

await run();
