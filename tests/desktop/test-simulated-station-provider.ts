import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SIMULATED_STATION_PROVIDER_REVISION,
  DesktopSimulatedStationSafetyProvider,
  SimulatedStationProviderService,
  simulatedSafetyTestBarrierPaths,
  simulatedStationControlDescriptor,
} from "../../src/desktop/simulated-station-provider.js";

const roots: string[] = [];
const services: SimulatedStationProviderService[] = [];

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.stop()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-simulator-provider-"));
  roots.push(root);
  const statePath = join(root, "state.json");
  const service = new SimulatedStationProviderService(statePath);
  services.push(service);
  return { root, statePath, service };
}

describe("SimulatedStationProviderService", () => {
  it("uses an exact bundled revision and a descriptor without executable actions", () => {
    const descriptor = simulatedStationControlDescriptor();
    expect(SIMULATED_STATION_PROVIDER_REVISION).toMatch(/^[a-f0-9]{64}$/);
    expect(descriptor.safetyProvider.providerRevision).toBe(SIMULATED_STATION_PROVIDER_REVISION);
    expect(JSON.stringify(descriptor)).not.toMatch(/outOfBand|method|set-parameter|call-driver/i);
  });

  it("rejects unauthenticated access and bounds normal parameter writes", async () => {
    const { service } = setup();
    const endpoint = await service.start();

    expect((await fetch(`${endpoint.url}/v1/parameter/demo_gate/dac1`)).status).toBe(401);
    const invalid = await fetch(`${endpoint.url}/v1/parameter/demo_gate/dac1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ value: 1.5 }),
    });
    expect(invalid.status).toBe(422);
  });

  it("persists exactly-once abort results across retries and provider restarts", async () => {
    const { statePath, service } = setup();
    const endpoint = await service.start();
    const write = await fetch(`${endpoint.url}/v1/parameter/demo_gate/dac1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ value: 0.73 }),
    });
    expect(write.ok).toBe(true);

    const first = await service.requestSafety("abort", "operation-1");
    const replay = await service.requestSafety("abort", "operation-1");
    expect(first).toMatchObject({
      operationId: "operation-1",
      finalReadbacks: { "demo_gate.dac1": 0 },
      executionCount: 1,
      idempotentReplay: false,
    });
    expect(replay).toMatchObject({ executionCount: 1, idempotentReplay: true });
    await service.stop();

    const restarted = new SimulatedStationProviderService(statePath);
    services.push(restarted);
    const afterRestart = await restarted.requestSafety("abort", "operation-1");
    expect(afterRestart).toMatchObject({ executionCount: 1, idempotentReplay: true });
    const persisted = JSON.parse(readFileSync(statePath, "utf8")) as { operations: Record<string, unknown> };
    expect(Object.keys(persisted.operations)).toEqual(["abort:operation-1"]);
  });

  it("fails closed when preserve state is requested but unsupported", async () => {
    const { service } = setup();
    await expect(service.requestSafety("finalize", "operation-preserve", true))
      .rejects.toThrow(/does not support preserveDeclaredState/i);
  });

  it("executes abort and finalization once per phase under one durable operationId", async () => {
    const { service } = setup();
    const firstAbort = await service.requestSafety("abort", "operation-phased");
    const firstFinalize = await service.requestSafety("finalize", "operation-phased");
    const replayAbort = await service.requestSafety("abort", "operation-phased");
    const replayFinalize = await service.requestSafety("finalize", "operation-phased");

    expect(firstAbort).toMatchObject({ kind: "abort", executionCount: 1, idempotentReplay: false });
    expect(firstFinalize).toMatchObject({ kind: "finalize", executionCount: 1, idempotentReplay: false });
    expect(replayAbort).toMatchObject({ kind: "abort", executionCount: 1, idempotentReplay: true });
    expect(replayFinalize).toMatchObject({ kind: "finalize", executionCount: 1, idempotentReplay: true });
    await expect(service.verifySafetyState("operation-phased")).resolves.toMatchObject({
      safe: true,
      readbacks: { "demo_gate.dac1": 0 },
    });
  });

  it("holds a simulated provider response at the bounded release-test barrier", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-simulator-provider-barrier-"));
    roots.push(root);
    const barrierDirectory = join(root, "barrier");
    mkdirSync(barrierDirectory, { mode: 0o700 });
    const service = new SimulatedStationProviderService(join(root, "state.json"), { testBarrierDirectory: barrierDirectory });
    services.push(service);
    const paths = simulatedSafetyTestBarrierPaths(barrierDirectory);
    let settled = false;
    const result = service.requestSafety("finalize", "operation-barrier").finally(() => { settled = true; });
    const deadline = Date.now() + 2_000;
    while (!existsSync(paths.pending) && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    expect(existsSync(paths.pending)).toBe(true);
    expect(settled).toBe(false);
    writeFileSync(paths.release, "release\n", { encoding: "utf8", mode: 0o600 });
    await expect(result).resolves.toMatchObject({ operationId: "operation-barrier", executionCount: 1 });
  });

  it("reports unsafe readbacks without mutating them during verification", async () => {
    const { service } = setup();
    const endpoint = await service.start();
    await fetch(`${endpoint.url}/v1/parameter/demo_gate/dac1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ value: -0.25 }),
    });

    await expect(service.verifySafetyState()).resolves.toEqual({
      safe: false,
      failedInstruments: ["demo_gate"],
      readbacks: { "demo_gate.dac1": -0.25 },
    });
    await expect(service.verifySafetyState()).resolves.toEqual({
      safe: false,
      failedInstruments: ["demo_gate"],
      readbacks: { "demo_gate.dac1": -0.25 },
    });
  });

  it("implements the registry provider protocol with attributed fresh readbacks", async () => {
    const { service } = setup();
    const provider = new DesktopSimulatedStationSafetyProvider(service);
    const endpoint = await service.start();
    await fetch(`${endpoint.url}/v1/parameter/demo_gate/dac1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ value: 0.4 }),
    });

    await expect(provider.checkHealth("snapshot-1", false)).resolves.toMatchObject({
      healthy: true,
      readbacks: [{ instrument: "demo_gate", parameter: "dac1", value: 0.4 }],
    });
    await expect(provider.finalize("operation-1", false)).resolves.toMatchObject({
      operationId: "operation-1",
      steps: [{ stepId: "simulator-finalize", status: "completed" }],
    });
    await expect(provider.readFinal("operation-1")).resolves.toMatchObject({
      operationId: "operation-1",
      readbacks: [{ instrument: "demo_gate", parameter: "dac1", value: 0 }],
    });
  });

  it("uses the injected simulator HTTP timeout without changing the default", async () => {
    const { service } = setup();
    const originalTimeout = AbortSignal.timeout;
    const timeoutCalls: number[] = [];
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation((timeoutMs: number) => {
      timeoutCalls.push(timeoutMs);
      return originalTimeout.call(AbortSignal, timeoutMs);
    });
    try {
      const defaultProvider = new DesktopSimulatedStationSafetyProvider(service);
      await expect(defaultProvider.abort("operation-default-timeout-budget")).resolves.toMatchObject({
        operationId: "operation-default-timeout-budget",
        steps: [{ stepId: "simulator-abort", status: "completed" }],
      });

      const provider = new DesktopSimulatedStationSafetyProvider(service, 45_000);
      await expect(provider.abort("operation-timeout-budget")).resolves.toMatchObject({
        operationId: "operation-timeout-budget",
        steps: [{ stepId: "simulator-abort", status: "completed" }],
      });
      expect(timeoutCalls).toEqual([5_000, 45_000]);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("refuses corrupted persisted state instead of resetting hardware state silently", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-simulator-corrupt-"));
    roots.push(root);
    const statePath = join(root, "state.json");
    writeFileSync(statePath, JSON.stringify({ schemaVersion: 1, parameters: { "demo_gate.dac1": 8 }, operations: {} }), "utf8");
    expect(() => new SimulatedStationProviderService(statePath)).toThrow(/persisted simulated Station state is invalid/i);
  });
});
