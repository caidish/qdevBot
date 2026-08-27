import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord);
}

async function publicJupyterSessions(jupyterLabUrl: string): Promise<Array<{
  id?: unknown;
  path?: unknown;
  kernel?: { id?: unknown };
}>> {
  const lab = new URL(jupyterLabUrl);
  const token = lab.searchParams.get("token");
  assert.ok(token, "public JupyterLab URL must contain its runtime token");
  const sessionsUrl = new URL("/api/sessions", lab.origin);
  sessionsUrl.searchParams.set("token", token);
  const response = await fetch(sessionsUrl);
  assert.equal(response.status, 200);
  const payload: unknown = await response.json();
  assert.ok(Array.isArray(payload), "public Jupyter sessions endpoint must return an array");
  return payload as Array<{ id?: unknown; path?: unknown; kernel?: { id?: unknown } }>;
}

async function waitForPublicKernelIdle(
  jupyterLabUrl: string,
  kernelId: string,
  timeoutMs = 45_000,
): Promise<void> {
  const lab = new URL(jupyterLabUrl);
  const token = lab.searchParams.get("token");
  assert.ok(token, "public JupyterLab URL must contain its runtime token");
  const kernelUrl = new URL(`/api/kernels/${encodeURIComponent(kernelId)}`, lab.origin);
  kernelUrl.searchParams.set("token", token);
  const deadline = Date.now() + timeoutMs;
  let lastState = "unavailable";
  while (Date.now() < deadline) {
    const response = await fetch(kernelUrl);
    if (response.status === 200) {
      const payload = await response.json() as { id?: unknown; execution_state?: unknown };
      assert.equal(payload.id, kernelId, "public Jupyter kernel status must retain the exact Session kernel identity");
      lastState = String(payload.execution_state ?? "missing");
      if (payload.execution_state === "idle") return;
    } else {
      lastState = `HTTP ${response.status}`;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Real Jupyter kernel did not become idle before Session Response release (${lastState}).`);
}

async function run(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-real-pre-start-kernel-race-"));
  const projectPath = join(root, "project");
  const runtimeRoot = join(root, "runtime");
  const store = DesktopProjectStore.create(projectPath, "Real pre-startKernel control race");
  const registry = new DesktopStationRegistry(join(root, "stations"));
  const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
  const first = store.createExperiment({ name: "First real control", stationId: station.stationId });
  const second = store.createExperiment({ name: "Rejected concurrent control", stationId: station.stationId });
  const driver = new LocalDesktopRuntimeDriver({ pythonPath: PYTHON, runtimeRoot });
  const snapshot = registry.snapshot(projectPath, station.stationId, driver.getRuntimeIdentity());
  store.freezeExperimentStation(first.experimentId, snapshot.snapshotId);
  store.freezeExperimentStation(second.experimentId, snapshot.snapshotId);

  const events: DesktopLifecycleEvent[] = [];
  let resolveFrontendRequired: ((event: DesktopLifecycleEvent) => void) | undefined;
  const frontendRequired = new Promise<DesktopLifecycleEvent>((resolveEvent) => {
    resolveFrontendRequired = resolveEvent;
  });
  const lifecycle = new DesktopLifecycleSupervisor(store, driver, (event) => {
    events.push(structuredClone(event));
    if (event.eventType === "experiment.control.frontend.required") resolveFrontendRequired?.(event);
  }, 60_000);

  const originalFetch = globalThis.fetch;
  let sessionPostCount = 0;
  const sessionPostUrls: string[] = [];
  let resolveFirstSessionCreated: (() => void) | undefined;
  const firstSessionCreated = new Promise<void>((resolveCreated) => { resolveFirstSessionCreated = resolveCreated; });
  let releaseFirstSessionResponse: (() => void) | undefined;
  const firstSessionResponseMayReturn = new Promise<void>((resolveRelease) => {
    releaseFirstSessionResponse = resolveRelease;
  });
  let comm: RuntimeActiveCellComm | null = null;
  let kernelId: string | null = null;

  try {
    await bounded(lifecycle.openProject(), "real Project Jupyter startup", 45_000);
    const jupyterLabUrl = lifecycle.getStatus().jupyterLabUrl;
    assert.equal(typeof jupyterLabUrl, "string");

    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? (typeof input === "string" || input instanceof URL ? "GET" : input.method);
      const parsed = new URL(url);
      if (method === "POST" && parsed.pathname === "/api/sessions") {
        sessionPostCount += 1;
        sessionPostUrls.push(url);
        const response = await originalFetch(input, init);
        if (sessionPostCount === 1) {
          resolveFirstSessionCreated?.();
          await firstSessionResponseMayReturn;
        }
        return response;
      }
      return await originalFetch(input, init);
    };

    let firstSettled = false;
    const firstOutcomePromise = lifecycle.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      profile: "measurement",
      confirmIdentityQueries: true,
    }).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    ).finally(() => { firstSettled = true; });

    await bounded(firstSessionCreated, "first real Jupyter Session creation", 45_000);
    for (let turn = 0; turn < 8; turn += 1) await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));

    const secondOutcome = await bounded(lifecycle.startExperiment({
      experimentId: second.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      profile: "measurement",
      confirmIdentityQueries: true,
    }).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    ), "concurrent control rejection", 2_000);

    const runtimeSessionsDuringRace = await publicJupyterSessions(jupyterLabUrl as string);
    const persistedDuringRace = store.getProject().experiments.flatMap((experiment) => (
      experiment.sessions.map((session) => ({ experimentId: experiment.experimentId, ...session }))
    ));
    const brokerDuringRace = driver.getDeviceWriteBrokerStatus();
    assert.equal(firstSettled, false, "the first public startExperiment/startKernel must remain pending behind its real Session Response");
    assert.equal(sessionPostCount, 1, "the runtime startKernel boundary must dispatch exactly one Jupyter Session POST");
    assert.equal(sessionPostUrls.length, 1);
    const internalSessionOrigin = new URL(sessionPostUrls[0]!);
    const publicBrowserOrigin = new URL(jupyterLabUrl as string);
    assert.equal(internalSessionOrigin.hostname, "127.0.0.1");
    assert.equal(publicBrowserOrigin.hostname, "localhost");
    assert.equal(internalSessionOrigin.port, publicBrowserOrigin.port);
    assert.equal(runtimeSessionsDuringRace.length, 1, "Jupyter must own exactly one real Session/kernel during the held Response race");
    assert.equal(typeof runtimeSessionsDuringRace[0]?.id, "string");
    assert.equal(typeof runtimeSessionsDuringRace[0]?.kernel?.id, "string");
    assert.equal(runtimeSessionsDuringRace[0]?.path, first.mainNotebook);
    await waitForPublicKernelIdle(
      jupyterLabUrl as string,
      runtimeSessionsDuringRace[0]!.kernel!.id as string,
    );
    assert.equal(firstSettled, false, "the first start must remain pending after its real kernel reaches idle");
    assert.equal(persistedDuringRace.length, 1);
    assert.equal(persistedDuringRace[0]?.experimentId, first.experimentId);
    assert.equal(persistedDuringRace[0]?.kernelMode, "control");
    assert.equal(persistedDuringRace[0]?.status, "starting");
    assert.equal(store.getProject().experiments.find((entry) => entry.experimentId === second.experimentId)?.sessions.length, 0);
    assert.equal(brokerDuringRace.boundKernelId, undefined, "no runtime binding may commit before startKernel returns");
    assert.equal(brokerDuringRace.boundMcpEndpoint, undefined);
    assert.equal(brokerDuringRace.normalWritesAuthorized, false);
    assert.equal(events.filter((event) => event.eventType === "experiment.control.frontend.required").length, 0);
    assert.equal(secondOutcome.status, "rejected");
    if (secondOutcome.status === "rejected") assert.match(secondOutcome.error, /already controls instruments/i);

    releaseFirstSessionResponse?.();
    const postRelease = await bounded(Promise.race([
      frontendRequired.then((event) => ({ kind: "frontend-required" as const, event })),
      firstOutcomePromise.then((outcome) => ({ kind: "start-outcome" as const, outcome })),
    ]), "real frontend-required event or terminal start outcome after Session Response release", 120_000);
    assert.equal(
      postRelease.kind,
      "frontend-required",
      postRelease.kind === "start-outcome"
        ? `real control start settled before frontend attestation: ${JSON.stringify(postRelease.outcome)}`
        : undefined,
    );
    const required = postRelease.event;
    assert.equal(required.eventType, "experiment.control.frontend.required");
    assert.equal(required.experimentId, first.experimentId);
    const payload = required.payload as { controlKernelId?: unknown; jupyterLabUrl?: unknown; notebookPath?: unknown };
    assert.equal(typeof payload.controlKernelId, "string");
    assert.equal(payload.controlKernelId, runtimeSessionsDuringRace[0]?.kernel?.id);
    assert.equal(payload.jupyterLabUrl, jupyterLabUrl);
    assert.equal(payload.notebookPath, first.mainNotebook);
    kernelId = payload.controlKernelId as string;
    comm = await RuntimeActiveCellComm.connect(jupyterLabUrl as string, kernelId);
    comm.openActiveCell(kernelId, { notebookPath: first.mainNotebook, text: "real pre-startKernel race attestation" });

    const firstOutcome = await bounded(firstOutcomePromise, "first real control completion", 45_000);
    assert.equal(firstOutcome.status, "fulfilled");
    const finalSessions = store.getProject().experiments.flatMap((experiment) => (
      experiment.sessions.map((session) => ({ experimentId: experiment.experimentId, ...session }))
    ));
    assert.equal(sessionPostCount, 1);
    assert.equal(finalSessions.length, 1);
    assert.equal(finalSessions[0]?.experimentId, first.experimentId);
    assert.equal(finalSessions[0]?.status, "running");
    assert.equal(events.filter((event) => event.eventType === "experiment.control.frontend.required").length, 1);
    assert.equal(events.filter((event) => event.eventType === "experiment.control.frontend.attested").length, 1);
    assert.equal(events.filter((event) => event.eventType === "experiment.control.ready").length, 1);
    assert.deepEqual(lifecycle.getControlSession(), {
      experimentId: first.experimentId,
      sessionId: finalSessions[0]?.sessionId,
    });
    const finalBroker = driver.getDeviceWriteBrokerStatus();
    assert.equal(finalBroker.boundKernelId, kernelId, "exactly one real control binding must commit after attestation");
    assert.equal(finalBroker.normalWritesAuthorized, true);
    assert.equal(ledger(finalBroker.ledgerPath).filter((entry) => entry.kind === "normal-writes-authorized").length, 1);
    const runtimeSessionsAfterAttestation = await publicJupyterSessions(jupyterLabUrl as string);
    assert.equal(runtimeSessionsAfterAttestation.length, 1);
    assert.equal(runtimeSessionsAfterAttestation[0]?.kernel?.id, kernelId);
  } finally {
    releaseFirstSessionResponse?.();
    globalThis.fetch = originalFetch;
    comm?.close();
    if (lifecycle.getControlSession()) {
      await bounded(lifecycle.emergencyStop(first.experimentId, "fixture cleanup"), "real control cleanup", 30_000)
        .catch(() => undefined);
    }
    if (kernelId) await driver.stopKernel(kernelId).catch(() => undefined);
    await driver.stopProjectServer().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
}

await run();
