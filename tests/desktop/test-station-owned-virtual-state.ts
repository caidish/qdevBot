import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DesktopStationOwnedVirtualStateHost,
  type DesktopStationOwnedVirtualStateBridge,
} from "../../src/desktop/station-owned-virtual-state.js";
import { applyPrivateMode } from "../../src/desktop/platform-filesystem.js";
import { loadReviewedStationSafetyProviderPackage } from "../../src/desktop/station-safety-provider-package-loader.js";

const roots: string[] = [];
const hosts: DesktopStationOwnedVirtualStateHost[] = [];

const bridge: DesktopStationOwnedVirtualStateBridge = {
  schemaVersion: "qdevbot.station-owned-virtual-state/1",
  parameters: [{
    instrument: "qdb_xnedofzgi",
    parameter: "barrier_compensation",
    initialValue: "0",
    safeValue: "0",
    allowedValues: ["0", "1"],
  }],
};

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.stopAll()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-station-owned-virtual-"));
  roots.push(root);
  let writesAuthorized = false;
  const host = new DesktopStationOwnedVirtualStateHost(root, () => writesAuthorized);
  hosts.push(host);
  return {
    root,
    host,
    setWritesAuthorized(value: boolean) { writesAuthorized = value; },
  };
}

describe("DesktopStationOwnedVirtualStateHost", () => {
  it("shares one real virtual selector state between the control endpoint and safety provider host", async () => {
    const { host, setWritesAuthorized } = setup();
    const snapshotId = "snapshot-qdb-1";
    const endpoint = await host.startBridge(snapshotId, bridge);
    const parameterUrl = `${endpoint.url}/v1/parameter/qdb_xnedofzgi/barrier_compensation`;
    const headers = { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" };

    await expect(host.providerHost.virtualState.checkHealth(snapshotId, bridge)).resolves.toMatchObject({
      healthy: true,
      readbacks: [{ instrument: "qdb_xnedofzgi", parameter: "barrier_compensation", value: "0" }],
    });

    const fenced = await fetch(parameterUrl, { method: "POST", headers, body: JSON.stringify({ value: "1" }) });
    expect(fenced.status).toBe(423);
    setWritesAuthorized(true);
    const written = await fetch(parameterUrl, { method: "POST", headers, body: JSON.stringify({ value: "1" }) });
    expect(written.status).toBe(200);
    await expect(host.providerHost.virtualState.checkHealth(snapshotId, bridge)).resolves.toMatchObject({
      healthy: false,
      readbacks: [{ value: "1" }],
    });

    setWritesAuthorized(false);
    await expect(host.providerHost.virtualState.applySafety(
      snapshotId,
      bridge,
      "finalize",
      "operation-qdb-1",
    )).resolves.toMatchObject({
      operationId: "operation-qdb-1",
      steps: [{ status: "completed" }],
    });
    await expect(host.providerHost.virtualState.readFinal(
      snapshotId,
      bridge,
      "operation-qdb-1",
    )).resolves.toMatchObject({
      safe: true,
      readbacks: [{ value: "0" }],
    });
    const current = await fetch(parameterUrl, { headers });
    await expect(current.json()).resolves.toEqual({ value: "0" });
  });

  it("persists the exact bridge and exactly-once safety result across host restart", async () => {
    const { root, host, setWritesAuthorized } = setup();
    const snapshotId = "snapshot-qdb-restart";
    const endpoint = await host.startBridge(snapshotId, bridge);
    setWritesAuthorized(true);
    await fetch(`${endpoint.url}/v1/parameter/qdb_xnedofzgi/barrier_compensation`, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ value: "1" }),
    });
    await host.providerHost.virtualState.applySafety(snapshotId, bridge, "abort", "operation-restart");
    await host.stopAll();

    const restarted = new DesktopStationOwnedVirtualStateHost(root, () => false);
    hosts.push(restarted);
    const replay = await restarted.providerHost.virtualState.applySafety(
      snapshotId,
      bridge,
      "abort",
      "operation-restart",
    );
    expect(replay.steps[0]?.detail).toMatch(/previously completed/i);
    await expect(restarted.providerHost.virtualState.readFinal(
      snapshotId,
      bridge,
      "operation-restart",
    )).resolves.toMatchObject({ safe: true, readbacks: [{ value: "0" }] });
    const persisted = JSON.parse(readFileSync(join(root, `${snapshotId}.json`), "utf8")) as {
      operations: Record<string, { executionCount: number }>;
    };
    expect(persisted.operations["abort:operation-restart"]?.executionCount).toBe(1);
  });

  it("rejects undeclared selector values without changing state", async () => {
    const { host, setWritesAuthorized } = setup();
    const endpoint = await host.startBridge("snapshot-qdb-domain", bridge);
    setWritesAuthorized(true);
    const response = await fetch(`${endpoint.url}/v1/parameter/qdb_xnedofzgi/barrier_compensation`, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ value: "unexpected" }),
    });
    expect(response.status).toBe(422);
    await expect(host.providerHost.virtualState.checkHealth("snapshot-qdb-domain", bridge))
      .resolves.toMatchObject({ healthy: true, readbacks: [{ value: "0" }] });
  });

  it("loads a reviewed provider whose methods operate on the shared virtual state", async () => {
    const { root, host, setWritesAuthorized } = setup();
    const configDirectory = join(root, "config");
    const providerId = "qdevbot.test-virtual-state";
    const source = [
      "export default function create(manifest, host) {",
      `  const bridge = ${JSON.stringify(bridge)};`,
      "  let snapshotId = null;",
      "  return {",
      "    providerId: manifest.providerId, providerRevision: manifest.providerRevision, virtualStateBridge: bridge,",
      "    async checkHealth(id) { snapshotId = id; return host.virtualState.checkHealth(id, bridge); },",
      "    async abort(operationId) { return host.virtualState.applySafety(snapshotId, bridge, 'abort', operationId); },",
      "    async finalize(operationId) { return host.virtualState.applySafety(snapshotId, bridge, 'finalize', operationId); },",
      "    async readFinal(operationId) { return host.virtualState.readFinal(snapshotId, bridge, operationId); },",
      "  };",
      "}",
      "",
    ].join("\n");
    const revision = createHash("sha256").update(source).digest("hex");
    const packagePath = join(configDirectory, "station-safety", "providers", providerId, revision);
    mkdirSync(packagePath, { recursive: true, mode: 0o700 });
    for (const path of [
      join(configDirectory, "station-safety"),
      join(configDirectory, "station-safety", "providers"),
      join(configDirectory, "station-safety", "providers", providerId),
      packagePath,
    ]) applyPrivateMode(path, 0o700);
    writeFileSync(join(packagePath, "provider.mjs"), source, { mode: 0o600 });
    writeFileSync(join(packagePath, "manifest.json"), JSON.stringify({
      schemaVersion: "qdevbot.station-safety-provider-package/1",
      providerId,
      providerRevision: revision,
      implementationSha256: revision,
      provenance: "station-owned-reviewed-package",
      entrypoint: "provider.mjs",
      reviewed: true,
    }), { mode: 0o600 });
    applyPrivateMode(join(packagePath, "provider.mjs"), 0o600);
    applyPrivateMode(join(packagePath, "manifest.json"), 0o600);

    const loaded = await loadReviewedStationSafetyProviderPackage({
      configDirectory,
      providerId,
      providerRevision: revision,
      implementationSha256: revision,
      host: host.providerHost,
    });
    await expect(loaded.provider.checkHealth("snapshot-provider", false))
      .resolves.toMatchObject({ healthy: true, readbacks: [{ value: "0" }] });
    expect(loaded.provider.virtualStateBridge).toEqual(bridge);
    const endpoint = await host.startBridge("snapshot-provider", bridge);
    setWritesAuthorized(true);
    await fetch(`${endpoint.url}/v1/parameter/qdb_xnedofzgi/barrier_compensation`, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ value: "1" }),
    });
    await expect(loaded.provider.checkHealth("snapshot-provider", false))
      .resolves.toMatchObject({ healthy: false, readbacks: [{ value: "1" }] });
    setWritesAuthorized(false);
    await loaded.provider.finalize("operation-provider", false);
    await expect(loaded.provider.readFinal("operation-provider"))
      .resolves.toMatchObject({ safe: true, readbacks: [{ value: "0" }] });
  });
});
