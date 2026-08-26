#!/usr/bin/env node

import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const KEEP = process.argv.includes("--keep");
const MAX_REQUEST_BYTES = 128 * 1024;
const ALLOWED_TOOLS = new Set([
  "notebook_add_cell",
  "notebook_execute_active_cell",
  "notebook_read_active_cell",
  "notebook_read_active_cell_output",
  "notebook_read_variable",
]);

for (const path of [
  join(REPO_ROOT, "dist", "desktop", "local-runtime-driver.js"),
  join(REPO_ROOT, "dist", "desktop", "runtime-environment-service.js"),
  join(REPO_ROOT, "dist", "desktop", "project-store.js"),
  join(REPO_ROOT, "dist", "desktop", "station-registry.js"),
  join(REPO_ROOT, "dist", "desktop", "simulated-station-provider.js"),
  join(REPO_ROOT, "dist", "mcp", "instrmcp-adapter.js"),
]) {
  if (!existsSync(path)) throw new Error(`Missing compiled runtime artifact: ${path}. Run npm run build first.`);
}

const [
  { LocalDesktopRuntimeDriver },
  { defaultDesktopPython },
  { DesktopProjectStore },
  { DesktopStationRegistry },
  { simulatedStationControlDescriptor },
  { InstrMCPAdapter },
] = await Promise.all([
  import(join(REPO_ROOT, "dist", "desktop", "local-runtime-driver.js")),
  import(join(REPO_ROOT, "dist", "desktop", "runtime-environment-service.js")),
  import(join(REPO_ROOT, "dist", "desktop", "project-store.js")),
  import(join(REPO_ROOT, "dist", "desktop", "station-registry.js")),
  import(join(REPO_ROOT, "dist", "desktop", "simulated-station-provider.js")),
  import(join(REPO_ROOT, "dist", "mcp", "instrmcp-adapter.js")),
]);
const PYTHON = process.env.QDEVBOT_TEST_PYTHON ?? defaultDesktopPython();

function labFileUrl(labUrl, notebookPath) {
  const url = new URL(labUrl);
  url.pathname = `/lab/tree/${notebookPath.split("/").filter(Boolean).map(encodeURIComponent).join("/")}`;
  return url.toString();
}

function json(response, status, value) {
  const body = `${JSON.stringify(value)}\n`;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw new Error("Request body exceeds the harness limit.");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length > 0 ? JSON.parse(text) : {};
}

function safeError(error) {
  return error instanceof Error ? error.message : String(error);
}

const root = mkdtempSync(join(tmpdir(), "qdevbot-real-browser-"));
const projectPath = join(root, "project");
const store = DesktopProjectStore.create(projectPath, "QDevBot Browser Consent Test");
const registry = new DesktopStationRegistry(join(root, "stations"));
const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
const experiment = store.createExperiment({ name: "Consent Journey", stationId: station.stationId });
const driver = new LocalDesktopRuntimeDriver({
  pythonPath: PYTHON,
  runtimeRoot: join(root, "runtime"),
  startTimeoutMs: 90_000,
});
const snapshot = registry.snapshot(projectPath, station.stationId, driver.getRuntimeIdentity());
store.freezeExperimentStation(experiment.experimentId, snapshot.snapshotId);

let toolClient;
let control;
let harnessServer;
let shuttingDown = false;
const state = {
  phase: "starting",
  projectPath,
  experimentId: experiment.experimentId,
  stationId: station.stationId,
  stationSnapshotId: snapshot.snapshotId,
  notebookPath: experiment.mainNotebook,
  frontendAttested: false,
  stationHealthy: false,
  toolCall: null,
  error: null,
};

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  state.phase = "stopping";
  await new Promise((resolvePromise) => harnessServer?.close(() => resolvePromise()) ?? resolvePromise());
  await toolClient?.disconnect().catch(() => {});
  if (control?.kernelId) await driver.stopKernel(control.kernelId).catch(() => {});
  await driver.stopProjectServer().catch(() => {});
  if (!KEEP) rmSync(root, { recursive: true, force: true });
  process.exit(exitCode);
}

process.once("SIGINT", () => void shutdown(130));
process.once("SIGTERM", () => void shutdown(143));

try {
  const jupyter = await driver.startProjectServer(projectPath);
  control = await driver.startKernel(
    projectPath,
    experiment.experimentId,
    "control",
    snapshot.snapshotId,
  );
  const endpoint = await driver.bindInstrMcp(control.kernelId, snapshot.snapshotId);
  toolClient = new InstrMCPAdapter(
    { url: endpoint.url },
    { ignoreConfiguredDisabledTools: true },
  );
  await toolClient.connect({ discoverInstruments: false });

  Object.assign(state, {
    phase: "frontend-required",
    jupyterLabUrl: jupyter.url,
    jupyterNotebookUrl: labFileUrl(jupyter.url, experiment.mainNotebook),
    kernelId: control.kernelId,
    mcpEndpoint: endpoint.url,
  });

  harnessServer = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/state") {
        json(response, 200, state);
        return;
      }
      if (request.method === "POST" && url.pathname === "/tool") {
        if (!state.frontendAttested || !state.stationHealthy) {
          json(response, 409, { error: "The real Jupyter consent frontend and Station health are not authoritative yet." });
          return;
        }
        if (state.toolCall?.status === "pending") {
          json(response, 409, { error: "A consent-gated tool call is already pending." });
          return;
        }
        const input = await readJson(request);
        if (typeof input.name !== "string" || !ALLOWED_TOOLS.has(input.name)) {
          json(response, 400, { error: "Tool is not in the browser-harness allowlist." });
          return;
        }
        if (input.arguments !== undefined && (!input.arguments || typeof input.arguments !== "object" || Array.isArray(input.arguments))) {
          json(response, 400, { error: "Tool arguments must be an object." });
          return;
        }
        const startedAt = new Date().toISOString();
        state.toolCall = { name: input.name, status: "pending", startedAt };
        try {
          const result = await toolClient.callUnfiltered(input.name, input.arguments ?? {});
          state.toolCall = { name: input.name, status: "resolved", startedAt, endedAt: new Date().toISOString() };
          json(response, 200, { result });
        } catch (error) {
          state.toolCall = {
            name: input.name,
            status: "rejected",
            startedAt,
            endedAt: new Date().toISOString(),
            error: safeError(error),
          };
          json(response, 502, { error: safeError(error) });
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/shutdown") {
        json(response, 202, { stopping: true, rootPreserved: KEEP });
        setImmediate(() => void shutdown(0));
        return;
      }
      json(response, 404, { error: "Not found." });
    } catch (error) {
      json(response, 400, { error: safeError(error) });
    }
  });
  harnessServer.listen(0, "127.0.0.1", () => {
    const address = harnessServer.address();
    if (!address || typeof address === "string") throw new Error("Browser harness did not bind a TCP port.");
    state.harnessUrl = `http://127.0.0.1:${address.port}`;
    console.log(`QDEVBOT_BROWSER_HARNESS ${JSON.stringify(state)}`);
  });

  void driver.waitForControlFrontend(control.kernelId, snapshot.snapshotId).then(async () => {
    state.frontendAttested = true;
    state.phase = "checking-station";
    const health = await driver.checkStation(snapshot.snapshotId);
    state.stationHealthy = health.endpointStatus === "reachable"
      && !health.safetyLock
      && health.failures.length === 0
      && health.instruments.length > 0
      && health.instruments.every((instrument) => instrument.status === "healthy");
    state.phase = state.stationHealthy ? "ready" : "station-unhealthy";
    state.stationHealth = health;
  }).catch((error) => {
    state.phase = "frontend-failed";
    state.error = safeError(error);
  });
} catch (error) {
  state.phase = "startup-failed";
  state.error = safeError(error);
  console.error(`QDEVBOT_BROWSER_HARNESS_FAILED ${JSON.stringify(state)}`);
  await shutdown(1);
}
