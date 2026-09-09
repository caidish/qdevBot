import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import {
  DesktopAdapter,
  type CreateDesktopAgentBridgeOptions,
  type DesktopAgentBridge,
  type DesktopAgentBridgeEvent,
} from "../../../src/desktop/adapter.js";
import { DesktopConfigService } from "../../../src/desktop/config-service.js";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopEvent,
  type DesktopHarnessState,
  type DesktopRequest,
  type DesktopRuntimeStatus,
} from "../../../src/desktop/contract.js";
import {
  type DesktopDeviceWriteLedgerRecord,
  type DesktopDeviceWriteBrokerStatus,
} from "../../../src/desktop/device-write-broker.js";
import { DesktopLifecycleSupervisor } from "../../../src/desktop/lifecycle-supervisor.js";
import {
  LocalDesktopRuntimeDriver,
  matchesActiveCellFrontendSnapshot,
} from "../../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../../src/desktop/project-store.js";
import { DesktopRecentProjects } from "../../../src/desktop/recent-projects.js";
import { DesktopStationRegistry } from "../../../src/desktop/station-registry.js";
import { simulatedStationControlDescriptor } from "../../../src/desktop/simulated-station-provider.js";
import { InstrMCPAdapter } from "../../../src/mcp/instrmcp-adapter.js";
import { RuntimeActiveCellComm } from "./runtime-active-cell-comm.mjs";
import { suitePython } from "../suite-python.js";

const PYTHON = suitePython();
const OUTER_DEADLINE_MS = 180_000;
// A cold Windows browser/notebook attach must get the same budget as production.
const RUNTIME_START_TIMEOUT_MS = process.platform === "win32" ? 90_000 : 60_000;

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

function observeRejection<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => undefined);
  return promise;
}

async function terminateChild(child: ChildProcess | null, label: string): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once("error", () => resolve());
    child.once("exit", () => resolve());
    child.once("close", () => resolve());
  });
  child.kill("SIGKILL");
  await bounded(exited, `${label} termination`, 5_000);
}

function runtimeDiagnosticExcerpt(runtimeRoot: string): string {
  const candidates: string[] = [];
  const visit = (path: string): void => {
    if (!existsSync(path)) return;
    for (const entry of readdirSync(path)) {
      const child = join(path, entry);
      const metadata = statSync(child);
      if (metadata.isDirectory()) visit(child);
      else if (entry === "jupyter.log" || /(?:startup|status).*\.json$/i.test(entry)) candidates.push(child);
    }
  };
  visit(runtimeRoot);
  return candidates.slice(0, 6).map((path) => {
    const excerpt = readFileSync(path, "utf8").slice(-2_000)
      .replace(/([?&]token=)[^\s&]+/gi, "$1<redacted>")
      .replace(/("?(?:token|api[_-]?key|authorization)"?\s*[:=]\s*)[^,\s}]+/gi, "$1<redacted>");
    return `${path.slice(runtimeRoot.length) || path}: ${excerpt}`;
  }).join("\n");
}

async function waitForFile(path: string, label: string, timeoutMs = 15_000): Promise<void> {
  const startedAt = Date.now();
  while (!existsSync(path) || statSync(path).size === 0) {
    if (Date.now() - startedAt >= timeoutMs) throw new Error(`${label} did not become readable within ${timeoutMs}ms.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForRequiredControlFrontend(
  lifecycle: DesktopLifecycleSupervisor,
  timeoutMs = 30_000,
): Promise<NonNullable<ReturnType<DesktopLifecycleSupervisor["getStatus"]>["controlFrontend"]>> {
  const startedAt = Date.now();
  while (true) {
    const frontend = lifecycle.getStatus().controlFrontend;
    if (frontend?.phase === "required") return frontend;
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(`Control frontend requirement did not appear within ${timeoutMs}ms.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function labFileUrl(labUrl: string, notebookPath: string): string {
  const url = new URL(labUrl);
  url.pathname = `/lab/tree/${notebookPath.split("/").filter(Boolean).map(encodeURIComponent).join("/")}`;
  return url.toString();
}

async function selectControlNotebookCell(page: Page): Promise<() => Promise<void>> {
  const cells = page.locator(".jp-Notebook .jp-Cell");
  const firstCell = cells.first();
  await firstCell.waitFor({ state: "visible", timeout: 60_000 });
  await page.locator('.jp-Notebook-ExecutionIndicator[data-status="idle"]').first()
    .waitFor({ state: "attached", timeout: 60_000 });
  await firstCell.click();

  const originalCellCount = await cells.count();
  assert.ok(originalCellCount > 0, "the control notebook must contain a selectable cell");
  await page.locator('.jp-NotebookPanel-toolbar [data-jp-item-name="insert"]').click();
  await page.waitForFunction(
    (expected) => document.querySelectorAll(".jp-Notebook .jp-Cell").length === expected,
    originalCellCount + 1,
    { timeout: 15_000 },
  );

  const marker = "# qdevbot exact frontend readiness marker";
  const activeCellSnapshot = page.waitForEvent("console", {
    predicate: (message) => message.text().includes(`MCP Active Cell Bridge: Sent snapshot (${marker.length} chars)`),
    timeout: 30_000,
  });
  const insertedCell = cells.nth(originalCellCount);
  const insertedEditor = insertedCell.locator(".cm-content");
  await insertedEditor.click();
  await insertedEditor.fill(marker);
  await activeCellSnapshot;

  return async () => {
    const fileChangedDialog = page.locator(".jp-Dialog").filter({
      has: page.getByText("File Changed", { exact: true }),
    });
    let reverted = false;
    await page.addLocatorHandler(fileChangedDialog, async (dialog) => {
      await dialog.getByRole("button", { name: "Revert", exact: true }).click();
      reverted = true;
    });
    const restoreOriginalSelection = async (): Promise<void> => {
      await page.waitForFunction(
        (expected) => document.querySelectorAll(".jp-Notebook .jp-Cell").length === expected,
        originalCellCount,
        { timeout: 15_000 },
      );
      await cells.first().click();
    };
    try {
      // Keep the changed cell active until the kernel receives its Comm snapshot.
      // JupyterLab can move focus while the product attests the frontend; reselect
      // the marker cell before using the command-mode delete shortcut.
      await cells.first().hover({ timeout: 15_000 });
      if (reverted) {
        await restoreOriginalSelection();
        return;
      }
      if (await cells.count() !== originalCellCount) {
        try {
          await insertedCell.click({ timeout: 15_000 });
        } catch (error) {
          // Revert removes the marker while Playwright is retrying its click.
          if (!reverted) throw error;
        }
      }
      if (reverted) {
        await restoreOriginalSelection();
        return;
      }
      // A stable locator action gives a newly arrived dialog a chance to run the
      // handler before keyboard shortcuts can accidentally dismiss it.
      await cells.first().hover({ timeout: 15_000 });
      if (reverted) {
        await restoreOriginalSelection();
        return;
      }
      if (await cells.count() !== originalCellCount) {
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          (index) => {
            const cell = document.querySelectorAll(".jp-Notebook .jp-Cell")[index];
            return Boolean(cell?.classList.contains("jp-mod-active") || cell?.classList.contains("jp-mod-selected"));
          },
          originalCellCount,
          { timeout: 15_000 },
        );
        await page.keyboard.press("d");
        await page.keyboard.press("d");
      }
      await cells.first().click({ timeout: 15_000 });
      await restoreOriginalSelection();
    } finally {
      await page.removeLocatorHandler(fileChangedDialog);
    }
  };
}

async function waitForExactControlNotebook(
  driver: LocalDesktopRuntimeDriver,
  notebookPath: string,
  timeoutMs = 30_000,
): Promise<void> {
  const client = driver.getAgentInstrMcpAdapter();
  assert.ok(client, "the control runtime must expose its bound InstrMCP adapter");
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      last = mcpTextJson(await client.callUnfiltered("notebook_read_active_cell", {
        fresh_ms: 100,
        detailed: true,
      }), "exact control-notebook readiness");
      if (matchesActiveCellFrontendSnapshot(last, notebookPath)) return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`InstrMCP did not receive the exact active control notebook: ${JSON.stringify(last)}`);
}

function mcpTextJson(result: { content: Array<{ type: string; text?: string }> }, label: string): unknown {
  const block = result.content.find((candidate) => candidate.type === "text");
  assert.equal(block?.type, "text", `${label} must return MCP TextContent`);
  assert.equal(typeof block.text, "string", `${label} TextContent must contain JSON text`);
  return JSON.parse(block.text);
}

function pythonPathLiteral(path: string): string {
  return JSON.stringify(path.replaceAll("\\", "/"));
}

function qcodesValue(result: { content: Array<{ type: string; text?: string }> }, label: string): unknown {
  const payload = mcpTextJson(result, label);
  assert.ok(Array.isArray(payload), `${label} must return the detailed QCoDeS batch envelope`);
  assert.equal(payload.length, 1, `${label} must contain exactly one requested readback`);
  const reading = payload[0] as {
    value?: unknown;
    error?: unknown;
    query?: { instrument?: unknown; parameter?: unknown; fresh?: unknown };
  };
  assert.equal(reading.error, undefined, `${label} must not contain a readback error`);
  assert.deepEqual(reading.query, { instrument: "demo_gate", parameter: "dac1", fresh: true });
  return reading.value;
}

function exactQcodesValue(result: { content: Array<{ type: string; text?: string }> }, expected: number, label: string): void {
  assert.equal(qcodesValue(result, label), expected, `${label} must independently observe demo_gate.dac1=${expected}`);
}

async function waitForExactQcodesValue(
  client: InstrMCPAdapter,
  expected: number,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let observed: unknown;
  while (Date.now() < deadline) {
    const readback = await bounded(client.callUnfiltered("qcodes_get_parameter_values", {
      queries: JSON.stringify([{ instrument: "demo_gate", parameter: "dac1", fresh: true }]),
      detailed: true,
    }), label, Math.max(1, deadline - Date.now()));
    observed = qcodesValue(readback, label);
    if (observed === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(observed, expected, `${label} must independently observe demo_gate.dac1=${expected}`);
}

function exactDeviceGuardRejection(path: string, label: string): void {
  const result = JSON.parse(readFileSync(path, "utf8")) as { status?: unknown; error?: unknown };
  assert.equal(result.status, "rejected", `${label} must be rejected by the real QCoDeS setter guard`);
  assert.equal(typeof result.error, "string", `${label} must expose the real guard error`);
  assert.match(result.error, /unauthor|revok|stale|fenc|attested control frontend/i, `${label} must truthfully name a generic write-authority state`);
  assert.doesNotMatch(result.error, /Emergency Stop/i, `${label} must not invent an Emergency Stop cause`);
}

function desktopRequest(
  method: DesktopRequest["method"],
  payload: unknown,
  sessionId: string | null = null,
): DesktopRequest {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId: `real-fence-${method}`,
    sessionId,
    method,
    payload,
  } as DesktopRequest;
}

class RecoveryBridge implements DesktopAgentBridge {
  readonly sessionRef = "/tmp/qdevbot-device-fence-recovery-session.jsonl";
  private readonly listeners = new Set<(event: DesktopAgentBridgeEvent) => void>();
  private readonly harness: DesktopHarnessState;

  constructor(options: CreateDesktopAgentBridgeOptions) {
    this.harness = {
      goal: null,
      queue: [],
      loop: { active: false, iteration: 0 },
      todos: [],
      subagents: [],
      backgroundTasks: [],
      execution: { agentTurnRunning: false, modeRunning: false },
      model: {
        provider: "openai",
        modelId: options.model ?? "gpt-5.6-terra",
        thinkingLevel: options.thinkingLevel ?? "xhigh",
      },
      context: null,
      memory: { categories: [] },
      mcp: { connected: Boolean(options.instrMcpConfig), toolNames: [] },
      plan: null,
      workspace: { path: options.cwd },
      approval: { pending: false },
    };
  }

  async prompt(): Promise<void> {}
  async abort(): Promise<void> {}
  async dispose(): Promise<void> {}
  async continueAfterResume(): Promise<void> {}
  async reconcileForStop() {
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
  subscribe(listener: (event: DesktopAgentBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  getHarnessState(): DesktopHarnessState { return structuredClone(this.harness); }
  getInstrMcpConfiguration() {
    return {
      available: true,
      connected: this.harness.mcp.connected,
      tools: [],
      instruments: [],
      paramFilter: { enabled: true, drivers: {} },
    };
  }
  setInstrMcpToolEnabled() { return this.getInstrMcpConfiguration(); }
  setInstrMcpParamFilter() { return this.getInstrMcpConfiguration(); }
}

function kernelClient(
  runtimeRoot: string,
  kernelId: string,
  code: string,
  submittedPath: string,
  resultPath: string,
): ChildProcess {
  const script = [
    "import json, pathlib, queue, sys, time",
    "from jupyter_client import BlockingKernelClient",
    "runtime_root, kernel_id, code, submitted_path, result_path = sys.argv[1:]",
    "matches = list(pathlib.Path(runtime_root).glob('**/kernel-' + kernel_id + '.json'))",
    "assert len(matches) == 1, matches",
    "client = BlockingKernelClient(connection_file=str(matches[0]))",
    "client.load_connection_file()",
    "client.start_channels()",
    "try:",
    "    message_id = client.execute(code, store_history=False, allow_stdin=False)",
    "    pathlib.Path(submitted_path).write_text(message_id)",
    "    deadline = time.monotonic() + 30",
    "    while time.monotonic() < deadline:",
    "        try: reply = client.get_shell_msg(timeout=1)",
    "        except queue.Empty: continue",
    "        if reply.get('parent_header', {}).get('msg_id') != message_id: continue",
    "        pathlib.Path(result_path).write_text(json.dumps(reply.get('content', {})))",
    "        break",
    "    else: raise RuntimeError('queued direct Jupyter write did not settle')",
    "finally:",
    "    client.stop_channels()",
  ].join("\n");
  return spawn(PYTHON, ["-c", script, runtimeRoot, kernelId, code, submittedPath, resultPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
}

async function run(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-device-fence-runtime-"));
  const projectPath = join(root, "project");
  const runtimeRoot = join(root, "runtime");
  const gatePath = join(root, "release-post-revoke-writes");
  const activeStartedPath = join(root, "active-cell-started");
  const activeResultPath = join(root, "active-cell-result");
  const measureItStartedPath = join(root, "measureit-sweep-dispatch-waiting");
  const measureItResultPath = join(root, "measureit-sweep-result");
  const mcpExecuteStartedPath = join(root, "mcp-execute-code-started");
  const mcpExecuteResultPath = join(root, "mcp-execute-code-result");
  const directSubmittedPath = join(root, "direct-write-submitted");
  const directResultPath = join(root, "direct-write-result");
  const postRevokeMcpResultPath = join(root, "post-revoke-mcp-result");
  const postRevokeActiveResultPath = join(root, "post-revoke-active-result");
  const postRevokeDirectSubmittedPath = join(root, "post-revoke-direct-submitted");
  const postRevokeDirectResultPath = join(root, "post-revoke-direct-result");
  const postRevokeMeasureItSubmittedPath = join(root, "post-revoke-measureit-submitted");
  const postRevokeMeasureItResultPath = join(root, "post-revoke-measureit-result");
  const postRevokeZeroDirectSubmittedPath = join(root, "post-revoke-zero-direct-submitted");
  const postRevokeZeroDirectResultPath = join(root, "post-revoke-zero-direct-result");
  const postRevokeZeroMcpResultPath = join(root, "post-revoke-zero-mcp-result");
  const preRecoverySubmittedPath = join(root, "pre-recovery-direct-submitted");
  const preRecoveryResultPath = join(root, "pre-recovery-direct-result");
  const preRecoveryZeroSubmittedPath = join(root, "pre-recovery-zero-submitted");
  const preRecoveryZeroResultPath = join(root, "pre-recovery-zero-result");
  const postRecoverySubmittedPath = join(root, "post-recovery-direct-submitted");
  const postRecoveryResultPath = join(root, "post-recovery-direct-result");
  const postAttestationSubmittedPath = join(root, "post-attestation-direct-submitted");
  const postAttestationResultPath = join(root, "post-attestation-direct-result");
  const liveSetterSubmittedPath = join(root, "live-setter-submitted");
  const liveSetterEnteredPath = join(root, "live-setter-entered");
  const liveSetterReleasePath = join(root, "live-setter-release");
  const liveSetterResultPath = join(root, "live-setter-result");
  let browser: Browser | null = null;
  let directWriter: ChildProcess | null = null;
  let postRevokeDirectWriter: ChildProcess | null = null;
  let postRevokeMeasureItWriter: ChildProcess | null = null;
  let postRevokeZeroDirectWriter: ChildProcess | null = null;
  let preRecoveryWriter: ChildProcess | null = null;
  let preRecoveryZeroWriter: ChildProcess | null = null;
  let postRecoveryWriter: ChildProcess | null = null;
  let postAttestationWriter: ChildProcess | null = null;
  let liveSetterWriter: ChildProcess | null = null;
  let fetchRestore: (() => void) | null = null;
  let toolClient: InstrMCPAdapter | null = null;
  let lateFrontendComm: RuntimeActiveCellComm | null = null;
  let kernelId: string | null = null;
  let restartedDriver: LocalDesktopRuntimeDriver | null = null;
  let restartedKernelId: string | null = null;
  let phase = "runtime startup";
  const store = DesktopProjectStore.create(projectPath, "Real device fence integration");
  const registry = new DesktopStationRegistry(join(root, "stations"));
  const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
  const experiment = store.createExperiment({ name: "Fence", stationId: station.stationId });
  const driver = new LocalDesktopRuntimeDriver({
    pythonPath: PYTHON,
    runtimeRoot,
    startTimeoutMs: RUNTIME_START_TIMEOUT_MS,
    testSafetyProviderPhaseTimeoutMs: 60_000,
  });
  const lifecycle = new DesktopLifecycleSupervisor(store, driver);
  const snapshot = registry.snapshot(store.projectPath, station.stationId, driver.getRuntimeIdentity());
  store.freezeExperimentStation(experiment.experimentId, snapshot.snapshotId);

  try {
    phase = "JupyterLab startup";
    const opened = await lifecycle.openProject();
    assert.equal(opened.projectServer, "ready");
    assert.equal(typeof opened.jupyterLabUrl, "string");
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    phase = "product lifecycle control-kernel startup";
    const startPromise = observeRejection(lifecycle.startExperiment({
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      profile: "measurement",
    }));
    const requiredFrontend = await waitForRequiredControlFrontend(lifecycle);
    phase = "JupyterLab notebook frontend";
    await page.goto(labFileUrl(requiredFrontend.jupyterLabUrl, requiredFrontend.notebookPath), {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    const restoreControlNotebook = await selectControlNotebookCell(page);
    const started = await bounded(startPromise, "product lifecycle control start", 90_000);
    // Do not compete with the product's synchronous InstrMCP liveness challenge.
    // Verify the exact notebook independently while the marker cell remains active.
    await waitForExactControlNotebook(driver, experiment.mainNotebook);
    await restoreControlNotebook();
    const control = started.runtime.controlFrontend;
    assert.ok(control && control.phase === "attested", "product lifecycle must attest the real control frontend");
    const controlKernelId = control.controlKernelId;
    kernelId = controlKernelId;
    const endpoint = started.mcpEndpoint;
    assert.ok(endpoint, "product lifecycle must return the real InstrMCP endpoint");
    assert.equal(endpoint.url, "http://127.0.0.1:8123/mcp");
    toolClient = new InstrMCPAdapter({ url: endpoint.url }, { ignoreConfiguredDisabledTools: true });
    await bounded(toolClient.connect({ discoverInstruments: false }), "InstrMCP client connection", 15_000);
    const allow = page.getByRole("button", { name: "Allow", exact: true });

    phase = "independent nonzero device baseline";
    const baselineWrite = toolClient.callUnfiltered("notebook_execute_code", {
      code: "demo_gate.dac1(0.5)",
      timeout: 30,
    });
    await allow.waitFor({ state: "visible", timeout: 15_000 });
    await allow.click();
    const baselineWritePayload = mcpTextJson(
      await bounded(baselineWrite, "nonzero baseline write", 20_000),
      "nonzero baseline write",
    ) as { success?: boolean; blocked?: boolean; status?: string; has_error?: boolean };
    assert.deepEqual({
      success: baselineWritePayload.success,
      blocked: baselineWritePayload.blocked ?? false,
      status: baselineWritePayload.status,
      hasError: baselineWritePayload.has_error,
    }, { success: true, blocked: false, status: "completed", hasError: false });
    await waitForExactQcodesValue(toolClient, 0.5, "independent nonzero QCoDeS readback");

    phase = "real MeasureIt Sweep1D/SweepQueue arming";
    const measureItCode = [
      "import pathlib",
      "from qcodes.parameters import Parameter",
      "from measureit import Sweep1D",
      "from measureit.tools import ensure_qt",
      "from measureit.tools.sweep_queue import SweepQueue",
      "from PyQt5.QtCore import QThread",
      "ensure_qt()",
      "def qdevbot_fenced_measureit_set(value):",
      "    if value <= 0:",
      "        demo_gate.dac1(value)",
      "        return",
      `    pathlib.Path(${JSON.stringify(measureItStartedPath)}).write_text('real Sweep1D nonzero dispatch waiting at revoke gate')`,
      `    while not pathlib.Path(${JSON.stringify(gatePath)}).exists(): QThread.msleep(10)`,
      "    try:",
      "        demo_gate.dac1(value)",
      `        pathlib.Path(${JSON.stringify(measureItResultPath)}).write_text('accepted')`,
      "    except Exception as error:",
      `        pathlib.Path(${JSON.stringify(measureItResultPath)}).write_text('rejected:' + str(error))`,
      "        raise",
      "qdevbot_measureit_parameter = Parameter('qdevbot_measureit_fence_parameter', get_cmd=lambda: demo_gate.dac1(), set_cmd=qdevbot_fenced_measureit_set)",
      "qdevbot_measureit_sweep = Sweep1D(qdevbot_measureit_parameter, 0.5, 0.71, 0.21, inter_delay=0.1, save_data=False)",
      "qdevbot_measureit_queue = SweepQueue()",
      "qdevbot_measureit_queue.append(qdevbot_measureit_sweep)",
      "def qdevbot_post_fence_measureit_set(value):",
      "    try:",
      "        demo_gate.dac1(value)",
      `        pathlib.Path(${JSON.stringify(postRevokeMeasureItResultPath)}).write_text('accepted')`,
      "    except Exception as error:",
      `        pathlib.Path(${JSON.stringify(postRevokeMeasureItResultPath)}).write_text('rejected:' + str(error))`,
      "        raise",
      "qdevbot_post_fence_parameter = Parameter('qdevbot_post_fence_parameter', get_cmd=lambda: demo_gate.dac1(), set_cmd=qdevbot_post_fence_measureit_set)",
      "qdevbot_post_fence_sweep = Sweep1D(qdevbot_post_fence_parameter, 0.81, 0.82, 0.01, inter_delay=0.1, save_data=False)",
      "qdevbot_post_fence_queue = SweepQueue()",
      "qdevbot_post_fence_queue.append(qdevbot_post_fence_sweep)",
    ].join("\n");
    const measureItSetupOutcome = toolClient.callUnfiltered(
      "notebook_execute_code",
      { code: measureItCode, timeout: 30 },
    ).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await allow.waitFor({ state: "visible", timeout: 15_000 });
    await allow.click();
    const measureItSetupOutcomeValue = await bounded(
      measureItSetupOutcome,
      "real MeasureIt SweepQueue setup",
      20_000,
    );
    assert.equal(measureItSetupOutcomeValue.status, "fulfilled", `MeasureIt setup transport failed: ${JSON.stringify(measureItSetupOutcomeValue)}`);
    const measureItSetup = measureItSetupOutcomeValue.value;
    const measureItSetupBlock = measureItSetup.content.find((block) => block.type === "text");
    assert.equal(measureItSetupBlock?.type, "text", "MeasureIt setup must return an MCP TextContent result");
    const measureItSetupPayload = JSON.parse(measureItSetupBlock.text) as {
      success?: boolean;
      blocked?: boolean;
      status?: string;
      has_error?: boolean;
      error?: string;
    };
    assert.equal(measureItSetupPayload.success, true, `MeasureIt setup must execute successfully: ${measureItSetupBlock.text}`);
    assert.notEqual(measureItSetupPayload.blocked, true, `MeasureIt setup must not be scanner-blocked: ${measureItSetupBlock.text}`);
    assert.equal(measureItSetupPayload.status, "completed", `MeasureIt setup kernel execution must complete: ${measureItSetupBlock.text}`);
    assert.equal(measureItSetupPayload.has_error, false, `MeasureIt setup kernel execution must be error-free: ${measureItSetupBlock.text}`);
    const measureItStartOutcome = toolClient.callUnfiltered(
      "notebook_execute_code",
      { code: "qdevbot_measureit_queue.start(rts=False)", timeout: 30 },
    ).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await allow.waitFor({ state: "visible", timeout: 15_000 });
    await allow.click();
    const measureItStartOutcomeValue = await bounded(
      measureItStartOutcome,
      "real MeasureIt SweepQueue start",
      20_000,
    );
    assert.equal(measureItStartOutcomeValue.status, "fulfilled", `MeasureIt start transport failed: ${JSON.stringify(measureItStartOutcomeValue)}`);
    const measureItStart = measureItStartOutcomeValue.value;
    const measureItStartBlock = measureItStart.content.find((block) => block.type === "text");
    assert.equal(measureItStartBlock?.type, "text", "MeasureIt start must return an MCP TextContent result");
    const measureItStartPayload = JSON.parse(measureItStartBlock.text) as {
      success?: boolean;
      blocked?: boolean;
      status?: string;
      has_error?: boolean;
      error?: string;
    };
    assert.deepEqual({
      success: measureItStartPayload.success,
      status: measureItStartPayload.status,
      has_error: measureItStartPayload.has_error,
    }, {
      success: true,
      status: "completed",
      has_error: false,
    }, `MeasureIt queue start must complete in the control kernel without errors: ${measureItStartBlock.text}`);
    assert.notEqual(measureItStartPayload.blocked, true, `MeasureIt queue start must not be scanner-blocked: ${measureItStartBlock.text}`);
    try {
      await waitForFile(measureItStartedPath, "real MeasureIt Sweep1D dispatch marker");
    } catch (error) {
      const status = await bounded(
        toolClient.callUnfiltered("measureit_get_status", { detailed: true }),
        "MeasureIt diagnostic status",
        5_000,
      ).catch((statusError) => ({ statusError: String(statusError) }));
      throw new Error(`Real MeasureIt queue did not dispatch. setup=${JSON.stringify(measureItSetup)} start=${JSON.stringify(measureItStart)} status=${JSON.stringify(status)}`, { cause: error });
    }

    phase = "normal notebook_execute_code writer arming";
    await allow.waitFor({ state: "hidden", timeout: 5_000 });
    const mcpExecuteCode = [
      "import pathlib",
      "from PyQt5.QtCore import QThread",
      "class QdevbotFencedNotebookExecuteCodeWriter(QThread):",
      "    def run(self):",
      `        pathlib.Path(${JSON.stringify(mcpExecuteStartedPath)}).write_text('actual notebook_execute_code Qt writer armed')`,
      `        while not pathlib.Path(${JSON.stringify(gatePath)}).exists(): self.msleep(10)`,
      "        try:",
      "            demo_gate.dac1(0.725)",
      `            pathlib.Path(${JSON.stringify(mcpExecuteResultPath)}).write_text('accepted')`,
      "        except Exception as error:",
      `            pathlib.Path(${JSON.stringify(mcpExecuteResultPath)}).write_text('rejected:' + str(error))`,
      "qdevbot_fenced_notebook_execute_code_thread = QdevbotFencedNotebookExecuteCodeWriter()",
      "qdevbot_fenced_notebook_execute_code_thread.start()",
      "demo_gate.dac1(0.5)",
    ].join("\n");
    const mcpExecuteOutcome = toolClient.callUnfiltered(
      "notebook_execute_code",
      { code: mcpExecuteCode, timeout: 30 },
    ).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await allow.waitFor({ state: "visible", timeout: 15_000 });
    await allow.click();
    const mcpExecuteSubmission = await bounded(mcpExecuteOutcome, "normal notebook_execute_code submission", 20_000);
    assert.equal(mcpExecuteSubmission.status, "fulfilled", `notebook_execute_code submission failed before revoke: ${JSON.stringify(mcpExecuteSubmission)}`);
    const mcpExecuteSubmissionPayload = mcpTextJson(
      mcpExecuteSubmission.value,
      "normal notebook_execute_code submission",
    ) as { success?: boolean; blocked?: boolean; status?: string; has_error?: boolean };
    assert.deepEqual({
      success: mcpExecuteSubmissionPayload.success,
      blocked: mcpExecuteSubmissionPayload.blocked ?? false,
      status: mcpExecuteSubmissionPayload.status,
      hasError: mcpExecuteSubmissionPayload.has_error,
    }, { success: true, blocked: false, status: "completed", hasError: false },
    `normal notebook_execute_code must arm the real writer: ${JSON.stringify(mcpExecuteSubmissionPayload)}`);
    await waitForFile(mcpExecuteStartedPath, "actual notebook_execute_code writer marker");

    const activeCellCode = [
      "import pathlib",
      "from PyQt5.QtCore import QThread",
      `pathlib.Path(${pythonPathLiteral(activeStartedPath)}).write_text('started')`,
      `while not pathlib.Path(${pythonPathLiteral(gatePath)}).exists(): QThread.msleep(10)`,
      "try:",
      "    demo_gate.dac1(0.72)",
      `    pathlib.Path(${pythonPathLiteral(activeResultPath)}).write_text('accepted')`,
      "except Exception as error:",
      `    pathlib.Path(${pythonPathLiteral(activeResultPath)}).write_text('rejected:' + str(error))`,
    ].join("\n");
    await bounded(toolClient.callUnfiltered("notebook_add_cell", {
      cell_type: "code",
      position: "end",
      content: activeCellCode,
    }), "active-cell creation", 15_000);
    const addedCell = page.locator(".jp-Notebook .jp-CodeCell").last();
    await addedCell.waitFor({ state: "visible", timeout: 30_000 });
    assert.match(await addedCell.textContent() ?? "", /active-cell-started|pathlib\.Path/);
    await addedCell.click();
    phase = "active-cell selection and consent";
    const activeExecution = toolClient.callUnfiltered("notebook_execute_active_cell", {}).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await allow.waitFor({ state: "visible", timeout: 30_000 });
    await allow.click();
    await waitForFile(activeStartedPath, "queued active-cell start marker");
    assert.equal(existsSync(activeResultPath), false, "active-cell writer must remain armed behind the unreleased gate");

    phase = "armed-writer liveness proof";
    assert.equal(page.isClosed(), false, "JupyterLab page closed before the fence point");
    await page.locator(".jp-Notebook").waitFor({ state: "visible", timeout: 5_000 });
    const liveMeasureItStatus = await bounded(
      toolClient.callUnfiltered("measureit_get_status", { detailed: true }),
      "InstrMCP liveness query while writers are armed",
      5_000,
    );
    assert.match(JSON.stringify(liveMeasureItStatus), /qdevbot_measureit_queue|SweepQueue|active/i);

    const directCode = [
      "import pathlib, time",
      `while not pathlib.Path(${JSON.stringify(gatePath)}).exists(): time.sleep(0.01)`,
      "try:",
      "    demo_gate.dac1(0.73)",
      `    pathlib.Path(${JSON.stringify(directResultPath)}).write_text('accepted')`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(directResultPath)}).write_text('rejected:' + str(error))`,
    ].join("\n");
    directWriter = kernelClient(runtimeRoot, controlKernelId, directCode, directSubmittedPath, `${directResultPath}.reply`);
    await waitForFile(directSubmittedPath, "direct Jupyter queued-write marker");

    phase = "public device-write broker pre-revoke boundary";
    const broker = driver.getDeviceWriteBroker();
    const preRevokeLease = broker.acquireNormalWriteLease("real-pre-revoke-contract");
    const brokerBefore: DesktopDeviceWriteBrokerStatus = driver.getDeviceWriteBrokerStatus();
    assert.equal(brokerBefore.writesRevoked, false);
    assert.equal(brokerBefore.boundKernelId, controlKernelId);
    assert.equal(brokerBefore.boundMcpEndpoint, endpoint.url);

    phase = "atomic E-stop revocation before privileged provider dispatch";
    let operationId = "";
    const originalFetch = globalThis.fetch;
    fetchRestore = () => { globalThis.fetch = originalFetch; };
    let markProviderAbortDispatched!: () => void;
    let allowProviderAbort!: () => void;
    const providerAbortDispatched = new Promise<void>((resolve) => { markProviderAbortDispatched = resolve; });
    const providerAbortMayProceed = new Promise<void>((resolve) => { allowProviderAbort = resolve; });
    // Only the no-hardware bundled simulator receives the longer phase budget;
    // reviewed physical providers must retain the production 5-second bound.
    let abortDispatchBrokerStatus: DesktopDeviceWriteBrokerStatus | null = null;
    let finalizeDispatchesBeforeAbortRelease = 0;
    let finalizeDispatches = 0;
    let abortReleased = false;
    let observeLateFrontendMcpPolls = false;
    let lateFrontendActiveCellPolls = 0;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input
        : input instanceof URL ? input.href
          : input.url;
      if (url.endsWith("/v1/safety/abort")) {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) as { operationId?: string } : {};
        if (body.operationId) {
          assert.equal(operationId, "", "the product lifecycle must dispatch exactly one E-stop operation");
          operationId = body.operationId;
          abortDispatchBrokerStatus = driver.getDeviceWriteBrokerStatus();
          markProviderAbortDispatched();
          await providerAbortMayProceed;
        }
      }
      if (url.endsWith("/v1/safety/finalize")) {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) as { operationId?: string } : {};
        if (body.operationId === operationId) {
          finalizeDispatches += 1;
          if (!abortReleased) finalizeDispatchesBeforeAbortRelease += 1;
        }
      }
      if (
        observeLateFrontendMcpPolls
        && url.endsWith("/mcp")
        && typeof init?.body === "string"
        && /notebook_read_active_cell/.test(init.body)
      ) lateFrontendActiveCellPolls += 1;
      return await originalFetch(input, init);
    };
    const emergencyResultPromise = bounded(
      lifecycle.emergencyStop(experiment.experimentId, "real queued-write fence proof"),
      "real product-lifecycle E-stop",
      60_000,
    );
    await bounded(providerAbortDispatched, "privileged provider abort dispatch barrier", 15_000);
    assert.match(operationId, /^[0-9a-f-]{36}$/i, "the lifecycle must own a durable E-stop operation identity");
    assert.equal(
      abortDispatchBrokerStatus?.writesRevoked,
      true,
      "the broker must already be revoked at the exact provider abort-dispatch boundary",
    );
    assert.equal(abortDispatchBrokerStatus?.operationId, operationId);
    assert.ok((abortDispatchBrokerStatus?.epoch ?? brokerBefore.epoch) > brokerBefore.epoch);
    const brokerAfterRevokeBeforeProvider: DesktopDeviceWriteBrokerStatus = driver.getDeviceWriteBrokerStatus();
    assert.equal(brokerAfterRevokeBeforeProvider.writesRevoked, true);
    assert.equal(brokerAfterRevokeBeforeProvider.operationId, operationId);
    assert.ok(brokerAfterRevokeBeforeProvider.epoch > brokerBefore.epoch);
    assert.equal(finalizeDispatchesBeforeAbortRelease, 0, "finalize must not dispatch while abort is held at its barrier");
    assert.throws(
      () => broker.acquireNormalWriteLease("real-post-revoke-acquire"),
      /revok|fenc|emergency/i,
      "new normal-write lease acquisition must fail after atomic revocation",
    );
    await assert.rejects(
      preRevokeLease.dispatch(async () => undefined),
      /revok|fenc|emergency/i,
      "a lease acquired before E-stop must reject a new dispatch in the revoked epoch",
    );

    phase = "four queued normal writes rejected while privileged provider remains pending";
    writeFileSync(gatePath, "release");
    await Promise.all([
      activeExecution,
      waitForFile(activeResultPath, "active-cell rejection marker"),
      waitForFile(measureItResultPath, "MeasureIt rejection marker"),
      waitForFile(mcpExecuteResultPath, "notebook_execute_code rejection marker"),
      waitForFile(directResultPath, "direct Jupyter rejection marker"),
    ]);
    assert.match(readFileSync(activeResultPath, "utf8"), /^rejected:/);
    assert.match(readFileSync(measureItResultPath, "utf8"), /^rejected:/);
    assert.match(readFileSync(mcpExecuteResultPath, "utf8"), /^rejected:/);
    assert.match(readFileSync(directResultPath, "utf8"), /^rejected:/);

    const beforeProviderReadback = await bounded(toolClient.callUnfiltered("qcodes_get_parameter_values", {
      queries: JSON.stringify([{ instrument: "demo_gate", parameter: "dac1", fresh: true }]),
      detailed: true,
    }), "pre-provider independent QCoDeS readback", 15_000);
    exactQcodesValue(beforeProviderReadback, 0.5, "pre-provider independent QCoDeS readback");
    const ledgerBeforeProvider = readFileSync(brokerAfterRevokeBeforeProvider.ledgerPath, "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord);
    const revokeBeforeProviderIndex = ledgerBeforeProvider.findIndex((entry) => (
      entry.kind === "epoch-revoked" && entry.operationId === operationId
    ));
    assert.ok(revokeBeforeProviderIndex >= 0);
    const rejectionEvidenceBeforeProvider = ledgerBeforeProvider.slice(revokeBeforeProviderIndex + 1);
    assert.equal(rejectionEvidenceBeforeProvider.some((entry) => entry.kind === "privileged-safety-write-accepted"), false);
    for (const source of ["human-jupyter", "measureit-thread", "instrmcp-active-cell", "instrmcp-execute-code"] as const) {
      assert.ok(rejectionEvidenceBeforeProvider.some((entry) => entry.kind === "normal-write-rejected" && entry.source === source));
    }

    phase = "new post-revoke direct Jupyter write while privileged provider remains pending";
    const postRevokeDirectCode = [
      "import pathlib",
      "try:",
      "    demo_gate.dac1(0.83)",
      `    pathlib.Path(${JSON.stringify(postRevokeDirectResultPath)}).write_text('accepted')`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(postRevokeDirectResultPath)}).write_text('rejected:' + str(error))`,
    ].join("\n");
    postRevokeDirectWriter = kernelClient(
      runtimeRoot,
      controlKernelId,
      postRevokeDirectCode,
      postRevokeDirectSubmittedPath,
      `${postRevokeDirectResultPath}.reply`,
    );
    await waitForFile(postRevokeDirectSubmittedPath, "new post-revoke direct Jupyter submission");
    await waitForFile(postRevokeDirectResultPath, "new post-revoke direct Jupyter rejection");
    assert.match(readFileSync(postRevokeDirectResultPath, "utf8"), /^rejected:/);

    phase = "new post-revoke MeasureIt dispatch";
    postRevokeMeasureItWriter = kernelClient(
      runtimeRoot,
      controlKernelId,
      "qdevbot_post_fence_queue.start(rts=False)",
      postRevokeMeasureItSubmittedPath,
      `${postRevokeMeasureItResultPath}.reply`,
    );
    await waitForFile(postRevokeMeasureItSubmittedPath, "new post-revoke MeasureIt submission");
    await waitForFile(postRevokeMeasureItResultPath, "new post-revoke MeasureIt rejection");
    assert.match(readFileSync(postRevokeMeasureItResultPath, "utf8"), /^rejected:/);

    phase = "new post-revoke notebook_execute_code write";
    const postRevokeMcpCode = [
      "import pathlib",
      "try:",
      "    demo_gate.dac1(0.84)",
      `    pathlib.Path(${JSON.stringify(postRevokeMcpResultPath)}).write_text('accepted')`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(postRevokeMcpResultPath)}).write_text('rejected:' + str(error))`,
      "    raise",
    ].join("\n");
    const postRevokeMcpOutcomePromise = toolClient.callUnfiltered(
      "notebook_execute_code",
      { code: postRevokeMcpCode, timeout: 30 },
    ).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await Promise.race([
      allow.waitFor({ state: "visible", timeout: 3_000 }).then(() => allow.click()),
      postRevokeMcpOutcomePromise.then(() => undefined),
    ]).catch(() => undefined);
    const postRevokeMcpOutcome = await bounded(postRevokeMcpOutcomePromise, "new post-revoke notebook_execute_code rejection", 15_000);
    if (postRevokeMcpOutcome.status === "rejected") {
      assert.match(postRevokeMcpOutcome.error, /revok|fenc|emergency|normal.*write/i);
    } else {
      const payload = mcpTextJson(postRevokeMcpOutcome.value, "new post-revoke notebook_execute_code") as {
        success?: boolean;
        blocked?: boolean;
      };
      if (payload.success === true && payload.blocked !== true) {
        await waitForFile(postRevokeMcpResultPath, "new post-revoke notebook_execute_code kernel rejection");
        assert.match(readFileSync(postRevokeMcpResultPath, "utf8"), /^rejected:/);
      } else {
        assert.match(JSON.stringify(payload), /revok|fenc|emergency|normal.*write/i);
      }
    }

    phase = "new post-revoke active-cell write";
    const postRevokeActiveCode = [
      "import pathlib",
      "try:",
      "    demo_gate.dac1(0.85)",
      `    pathlib.Path(${pythonPathLiteral(postRevokeActiveResultPath)}).write_text('accepted')`,
      "except Exception as error:",
      `    pathlib.Path(${pythonPathLiteral(postRevokeActiveResultPath)}).write_text('rejected:' + str(error))`,
    ].join("\n");
    await bounded(toolClient.callUnfiltered("notebook_add_cell", {
      cell_type: "code",
      position: "end",
      content: postRevokeActiveCode,
    }), "post-revoke active-cell creation", 15_000);
    const postRevokeCell = page.locator(".jp-Notebook .jp-CodeCell").last();
    await postRevokeCell.waitFor({ state: "visible", timeout: 15_000 });
    await postRevokeCell.click();
    const postRevokeActiveOutcomePromise = toolClient.callUnfiltered("notebook_execute_active_cell", {}).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await Promise.race([
      allow.waitFor({ state: "visible", timeout: 3_000 }).then(() => allow.click()),
      postRevokeActiveOutcomePromise.then(() => undefined),
    ]).catch(() => undefined);
    const postRevokeActiveOutcome = await bounded(postRevokeActiveOutcomePromise, "new post-revoke active-cell rejection", 15_000);
    if (postRevokeActiveOutcome.status === "rejected") {
      assert.match(postRevokeActiveOutcome.error, /revok|fenc|emergency|normal.*write/i);
    } else {
      await waitForFile(postRevokeActiveResultPath, "new post-revoke active-cell kernel rejection");
      assert.match(readFileSync(postRevokeActiveResultPath, "utf8"), /^rejected:/);
    }

    phase = "normal-channel zero attempts while privileged provider remains pending";
    const zeroEvidenceStart = readFileSync(brokerAfterRevokeBeforeProvider.ledgerPath, "utf8")
      .trim().split("\n").filter(Boolean).length;
    const postRevokeZeroDirectCode = [
      "import pathlib",
      "try:",
      "    demo_gate.dac1(0)",
      `    pathlib.Path(${JSON.stringify(postRevokeZeroDirectResultPath)}).write_text('accepted')`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(postRevokeZeroDirectResultPath)}).write_text('rejected:' + str(error))`,
    ].join("\n");
    postRevokeZeroDirectWriter = kernelClient(
      runtimeRoot,
      controlKernelId,
      postRevokeZeroDirectCode,
      postRevokeZeroDirectSubmittedPath,
      `${postRevokeZeroDirectResultPath}.reply`,
    );
    await waitForFile(postRevokeZeroDirectSubmittedPath, "post-revoke normal-channel zero direct submission");
    await waitForFile(postRevokeZeroDirectResultPath, "post-revoke normal-channel zero direct rejection");
    assert.match(
      readFileSync(postRevokeZeroDirectResultPath, "utf8"),
      /^rejected:/,
      "a value of zero must not relabel a direct normal Jupyter write as privileged safety",
    );

    const postRevokeZeroMcpCode = [
      "import pathlib",
      "try:",
      "    demo_gate.dac1(0)",
      `    pathlib.Path(${JSON.stringify(postRevokeZeroMcpResultPath)}).write_text('accepted')`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(postRevokeZeroMcpResultPath)}).write_text('rejected:' + str(error))`,
      "    raise",
    ].join("\n");
    const postRevokeZeroMcpPromise = toolClient.callUnfiltered(
      "notebook_execute_code",
      { code: postRevokeZeroMcpCode, timeout: 30 },
    ).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await Promise.race([
      allow.waitFor({ state: "visible", timeout: 3_000 }).then(() => allow.click()),
      postRevokeZeroMcpPromise.then(() => undefined),
    ]).catch(() => undefined);
    const postRevokeZeroMcpOutcome = await bounded(
      postRevokeZeroMcpPromise,
      "post-revoke normal-channel InstrMCP zero rejection",
      15_000,
    );
    if (postRevokeZeroMcpOutcome.status === "rejected") {
      assert.match(postRevokeZeroMcpOutcome.error, /revok|fenc|emergency|normal.*write/i);
    } else {
      const payload = mcpTextJson(postRevokeZeroMcpOutcome.value, "post-revoke normal-channel InstrMCP zero") as {
        success?: boolean;
        blocked?: boolean;
      };
      if (payload.success === true && payload.blocked !== true) {
        await waitForFile(postRevokeZeroMcpResultPath, "post-revoke normal-channel InstrMCP zero kernel rejection");
        assert.match(readFileSync(postRevokeZeroMcpResultPath, "utf8"), /^rejected:/);
      } else {
        assert.match(JSON.stringify(payload), /revok|fenc|emergency|normal.*write/i);
      }
    }
    const zeroEvidence = readFileSync(brokerAfterRevokeBeforeProvider.ledgerPath, "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord)
      .slice(zeroEvidenceStart);
    for (const source of ["human-jupyter", "instrmcp-execute-code"] as const) {
      assert.ok(zeroEvidence.some((entry) => (
        entry.kind === "normal-write-rejected"
        && entry.channel === "normal"
        && entry.source === source
        && entry.epoch === brokerAfterRevokeBeforeProvider.epoch
        && entry.operationId === operationId
      )), `normal-channel zero attempt from ${source} must be rejected in the revoked epoch`);
    }
    assert.equal(
      zeroEvidence.some((entry) => entry.kind === "privileged-safety-write-accepted"),
      false,
      "normal zero attempts must never be reclassified onto the privileged channel",
    );

    const readback = await bounded(toolClient.callUnfiltered("qcodes_get_parameter_values", {
      queries: JSON.stringify([{ instrument: "demo_gate", parameter: "dac1", fresh: true }]),
      detailed: true,
    }), "provider-pending independent QCoDeS readback", 15_000);
    exactQcodesValue(readback, 0.5, "provider-pending independent QCoDeS readback");
    const ledger = readFileSync(brokerAfterRevokeBeforeProvider.ledgerPath, "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord);
    const revokeIndex = ledger.findIndex((entry) => entry.kind === "epoch-revoked" && entry.operationId === operationId);
    assert.ok(revokeIndex >= 0, "device ledger must contain the atomic epoch revocation");
    const afterRevoke = ledger.slice(revokeIndex + 1);
    assert.equal(afterRevoke.some((entry) => entry.kind === "normal-write-accepted"), false);
    for (const source of ["human-jupyter", "measureit-thread", "instrmcp-active-cell", "instrmcp-execute-code"] as const) {
      assert.ok(afterRevoke.some((entry) => entry.kind === "normal-write-rejected" && entry.source === source));
    }
    assert.equal(
      afterRevoke.some((entry) => entry.kind === "privileged-safety-write-accepted"),
      false,
      "no privileged write may occur before the held provider is released",
    );

    phase = "late exact frontend attestation while E-stop provider abort remains pending";
    lateFrontendComm = await RuntimeActiveCellComm.connect(
      requiredFrontend.jupyterLabUrl,
      controlKernelId,
    );
    lateFrontendComm.openActiveCell(controlKernelId, { notebookPath: experiment.mainNotebook });
    let lateActiveCell: {
      notebook_path?: unknown;
      cell_type?: unknown;
      cell_index?: unknown;
      cell_content?: unknown;
    } = {};
    const lateActiveCellDeadline = Date.now() + 5_000;
    while (Date.now() < lateActiveCellDeadline) {
      lateActiveCell = mcpTextJson(await bounded(toolClient.callUnfiltered(
        "notebook_read_active_cell",
        { fresh_ms: 2_000, detailed: true },
      ), "late exact public active-cell snapshot", 5_000), "late exact public active-cell snapshot") as typeof lateActiveCell;
      if (
        lateActiveCell.notebook_path === experiment.mainNotebook
        && lateActiveCell.cell_index === 0
        && lateActiveCell.cell_content === "qdevbot runtime notebook-path authorization proof"
      ) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual({
      notebookPath: lateActiveCell.notebook_path,
      cellType: lateActiveCell.cell_type,
      cellIndex: lateActiveCell.cell_index,
      cellContent: lateActiveCell.cell_content,
    }, {
      notebookPath: experiment.mainNotebook,
      cellType: "code",
      cellIndex: 0,
      cellContent: "qdevbot runtime notebook-path authorization proof",
    });
    const lateLedgerStart = ledger.length;
    let lateFrontendSettled = false;
    observeLateFrontendMcpPolls = true;
    const lateFrontendOutcomePromise = driver.waitForControlFrontend(
      controlKernelId,
      snapshot.snapshotId,
    ).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({
        status: "rejected" as const,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    void lateFrontendOutcomePromise.then(() => { lateFrontendSettled = true; });
    const latePollDeadline = Date.now() + 1_000;
    while (lateFrontendActiveCellPolls === 0 && Date.now() < latePollDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    observeLateFrontendMcpPolls = false;
    assert.ok(
      lateFrontendActiveCellPolls >= 1,
      "public waitForControlFrontend must attempt a real InstrMCP active-cell read while provider abort is pending",
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      lateFrontendSettled,
      false,
      "late exact frontend proof must remain pending while revoked authority and provider abort are both live",
    );
    const latePendingStatus = driver.getDeviceWriteBrokerStatus();
    assert.equal(latePendingStatus.writesRevoked, true);
    assert.equal(latePendingStatus.normalWritesAuthorized, false);
    assert.equal(latePendingStatus.operationId, operationId);
    let lateLeaseCallbacks = 0;
    await assert.rejects(
      preRevokeLease.dispatch(async () => { lateLeaseCallbacks += 1; }),
      /revok|fenc|emergency|stale|epoch/i,
    );
    assert.equal(lateLeaseCallbacks, 0, "late exact frontend proof must not let a revoked lease callback execute");
    const latePendingLedger = readFileSync(brokerAfterRevokeBeforeProvider.ledgerPath, "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord)
      .slice(lateLedgerStart);
    assert.equal(
      latePendingLedger.some((entry) => entry.kind === "normal-writes-authorized"),
      false,
      "late exact frontend proof must create zero true authorization transitions while E-stop is authoritative",
    );
    assert.equal(latePendingLedger.some((entry) => entry.kind === "normal-write-accepted"), false);
    assert.equal(finalizeDispatchesBeforeAbortRelease, 0);
    assert.equal(abortReleased, false);

    phase = "privileged same-device provider completion after normal zero rejection";
    abortReleased = true;
    allowProviderAbort();
    const emergencyResult = await emergencyResultPromise;
    fetchRestore();
    fetchRestore = null;
    assert.equal(emergencyResult.finalReadbacks["demo_gate.dac1"], 0);
    assert.equal(emergencyResult.runtime.safetyLock, true, "successful E-stop must remain locked pending explicit recovery");
    assert.equal(emergencyResult.session.status, "stopped");
    assert.equal(finalizeDispatches, 1, "privileged finalize must dispatch exactly once after the abort barrier is released");
    kernelId = null;
    const brokerAfter: DesktopDeviceWriteBrokerStatus = driver.getDeviceWriteBrokerStatus();
    assert.equal(brokerAfter.writesRevoked, true);
    assert.equal(
      brokerAfter.normalWritesAuthorized,
      false,
      "E-stop plus control cleanup must suspend frontend authorization before any explicit recovery",
    );
    assert.equal(brokerAfter.operationId, operationId);
    assert.equal(brokerAfter.epoch, brokerAfterRevokeBeforeProvider.epoch);
    const lateFrontendOutcome = await bounded(
      lateFrontendOutcomePromise,
      "late revoked frontend attestation rejection",
      25_000,
    );
    assert.equal(lateFrontendOutcome.status, "rejected");
    if (lateFrontendOutcome.status === "rejected") {
      assert.match(lateFrontendOutcome.error, /frontend|attest|authoriz|revok|fenc|timed out/i);
    }
    assert.equal(driver.getDeviceWriteBrokerStatus().normalWritesAuthorized, false);
    const completedLedger = readFileSync(brokerAfter.ledgerPath, "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord);
    const lateFullWindowLedger = completedLedger.slice(lateLedgerStart);
    assert.equal(
      lateFullWindowLedger.some((entry) => entry.kind === "normal-writes-authorized"),
      false,
      "late frontend attestation must never authorize during provider release or control cleanup",
    );
    assert.equal(
      lateFullWindowLedger.some((entry) => entry.kind === "normal-write-accepted"),
      false,
      "late frontend attestation must never commit a normal write during provider release or cleanup",
    );
    assert.ok(completedLedger.some((entry) => (
      entry.kind === "privileged-safety-write-accepted"
      && entry.operationId === operationId
      && entry.channel === "privileged-safety"
      && entry.epoch === brokerAfter.epoch
    )), "the provider zero must be the only same-device write accepted on the privileged channel");

    const persistedSafety = JSON.parse(readFileSync(
      join(projectPath, ".qdevbot", "safety-state.json"),
      "utf8",
    )) as Record<string, any>;
    assert.equal(persistedSafety.schemaVersion, 1);
    assert.equal(persistedSafety.safetyLock, true);
    assert.equal(persistedSafety.pendingOperation, undefined, "successful E-stop must durably acknowledge its operation");
    assert.equal(persistedSafety.lastFailure?.operationId, operationId);
    assert.equal(persistedSafety.lastFailure?.kind, "emergency-stop");
    assert.deepEqual(persistedSafety.lastFailure?.failedInstruments, []);
    assert.deepEqual(persistedSafety.lastFailure?.lastReadings, { "demo_gate.dac1": 0 });
    assert.equal(persistedSafety.lastFailure?.safetyRuleId, "simulated-safe-v1");
    assert.deepEqual(
      persistedSafety.lastFailure?.finalReadbackEvidence?.map(
        ({ instrument, parameter, value }: { instrument: string; parameter: string; value: unknown }) => ({
          instrument,
          parameter,
          value,
        }),
      ),
      [{ instrument: "demo_gate", parameter: "dac1", value: 0 }],
    );
    assert.deepEqual(
      persistedSafety.lastFailure?.stepResults?.map(
        ({ phase: stepPhase, status }: { phase: string; status: string }) => ({ phase: stepPhase, status }),
      ),
      [
        { phase: "abort", status: "completed" },
        { phase: "finalize", status: "completed" },
        { phase: "read-final", status: "completed" },
      ],
    );

    await toolClient.disconnect();
    toolClient = null;
    await browser.close();
    browser = null;
    await driver.stopProjectServer();
    phase = "device-write fence persistence across runtime-driver restart";
    restartedDriver = new LocalDesktopRuntimeDriver({
      projectPath,
      pythonPath: PYTHON,
      runtimeRoot,
      startTimeoutMs: RUNTIME_START_TIMEOUT_MS,
    });
    const restartedStatus: DesktopDeviceWriteBrokerStatus = restartedDriver.getDeviceWriteBrokerStatus();
    assert.equal(restartedStatus.writesRevoked, true);
    assert.equal(restartedStatus.normalWritesAuthorized, false);
    assert.equal(restartedStatus.operationId, operationId);
    assert.ok(restartedStatus.epoch >= brokerAfter.epoch);
    assert.throws(
      () => restartedDriver.getDeviceWriteBroker().acquireNormalWriteLease("post-restart-fenced-acquire"),
      /revok|fenc|emergency/i,
    );

    phase = "public recovery adapter startup on the restarted real runtime";
    let markRecoveryFrontendRequired!: (event: DesktopEvent<"experiment.control.frontend.required">) => void;
    let markRecoveryFrontendAttested!: (event: DesktopEvent<"experiment.control.frontend.attested">) => void;
    const recoveryFrontendRequired = new Promise<DesktopEvent<"experiment.control.frontend.required">>((resolve) => {
      markRecoveryFrontendRequired = resolve;
    });
    const recoveryFrontendAttested = new Promise<DesktopEvent<"experiment.control.frontend.attested">>((resolve) => {
      markRecoveryFrontendAttested = resolve;
    });
    const recoveryAdapter = new DesktopAdapter({
      createAgentBridge: async (options) => new RecoveryBridge(options),
      emitEvent: (event) => {
        if (event.eventType === "experiment.control.frontend.required") {
          markRecoveryFrontendRequired(event as DesktopEvent<"experiment.control.frontend.required">);
        }
        if (event.eventType === "experiment.control.frontend.attested") {
          markRecoveryFrontendAttested(event as DesktopEvent<"experiment.control.frontend.attested">);
        }
      },
      configService: new DesktopConfigService(join(root, "recovery-config")),
      stationRegistry: registry,
      recentProjects: new DesktopRecentProjects(join(root, "recovery-recent-projects.json")),
      createRuntimeDriver: () => restartedDriver!,
    });
    const initialized = await bounded(
      recoveryAdapter.handle(desktopRequest("initialize", { projectPath })),
      "restarted public Desktop initialization",
      60_000,
    );
    assert.equal(initialized.ok, true, JSON.stringify(initialized));
    const initializedPayload = initialized.payload as {
      project: { projectId: string };
      runtime: DesktopRuntimeStatus;
    };
    const restartedProjectId = initializedPayload.project.projectId;
    const lockedState = await recoveryAdapter.handle(desktopRequest("desktop.state.get", {}));
    assert.equal(lockedState.ok, true, JSON.stringify(lockedState));
    const { schemaVersion: _schemaVersion, ...publicPersistedSafety } = persistedSafety;
    assert.deepEqual(
      (lockedState.payload as { safety: { safetyLock: boolean; lastFailure?: { operationId?: string } } }).safety,
      publicPersistedSafety,
      "the public restart state must come byte-for-structure from the successful product E-stop durability",
    );
    assert.deepEqual(restartedDriver.getDeviceWriteBrokerStatus(), restartedStatus);

    phase = "actual restarted-runtime writer rejection before public recovery";
    const preRecoveryStore = DesktopProjectStore.open(projectPath);
    const preRecoverySession = preRecoveryStore.createSession({
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      profile: "measurement",
    });
    const preRecoveryControl = await restartedDriver.startKernel(
      projectPath,
      experiment.experimentId,
      "control",
      snapshot.snapshotId,
      {
        projectId: restartedProjectId,
        experimentId: experiment.experimentId,
        sessionId: preRecoverySession.sessionId,
        stationSnapshotId: snapshot.snapshotId,
      },
    );
    restartedKernelId = preRecoveryControl.kernelId;
    const preRecoveryCode = [
      "import pathlib",
      "try:",
      "    demo_gate.dac1(0.86)",
      `    pathlib.Path(${JSON.stringify(preRecoveryResultPath)}).write_text('accepted')`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(preRecoveryResultPath)}).write_text('rejected:' + str(error))`,
    ].join("\n");
    preRecoveryWriter = kernelClient(
      runtimeRoot,
      preRecoveryControl.kernelId,
      preRecoveryCode,
      preRecoverySubmittedPath,
      `${preRecoveryResultPath}.reply`,
    );
    await waitForFile(preRecoverySubmittedPath, "restarted pre-recovery direct Jupyter submission");
    await waitForFile(preRecoveryResultPath, "restarted pre-recovery direct Jupyter rejection");
    assert.match(readFileSync(preRecoveryResultPath, "utf8"), /^rejected:/);

    const preRecoveryZeroEvidenceStart = readFileSync(restartedStatus.ledgerPath, "utf8")
      .trim().split("\n").filter(Boolean).length;
    const preRecoveryZeroCode = [
      "import pathlib",
      "try:",
      "    demo_gate.dac1(0)",
      `    pathlib.Path(${JSON.stringify(preRecoveryZeroResultPath)}).write_text('accepted')`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(preRecoveryZeroResultPath)}).write_text('rejected:' + str(error))`,
    ].join("\n");
    preRecoveryZeroWriter = kernelClient(
      runtimeRoot,
      preRecoveryControl.kernelId,
      preRecoveryZeroCode,
      preRecoveryZeroSubmittedPath,
      `${preRecoveryZeroResultPath}.reply`,
    );
    await waitForFile(preRecoveryZeroSubmittedPath, "restarted pre-recovery normal zero submission");
    await waitForFile(preRecoveryZeroResultPath, "restarted pre-recovery normal zero rejection");
    assert.match(
      readFileSync(preRecoveryZeroResultPath, "utf8"),
      /^rejected:/,
      "restart must not authorize a normal-channel zero write before explicit recovery",
    );
    const preRecoveryZeroEvidence = readFileSync(restartedStatus.ledgerPath, "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord)
      .slice(preRecoveryZeroEvidenceStart);
    assert.ok(preRecoveryZeroEvidence.some((entry) => (
      entry.kind === "normal-write-rejected"
      && entry.channel === "normal"
      && entry.source === "human-jupyter"
      && entry.epoch === restartedStatus.epoch
      && entry.operationId === operationId
    )), "the restarted real QCoDeS zero attempt must remain normal-channel and rejected in the persisted epoch");
    await restartedDriver.stopKernel(preRecoveryControl.kernelId);
    restartedKernelId = null;

    phase = "public recovery confirmation and provider verification binding";
    const deniedRecovery = await recoveryAdapter.handle(desktopRequest("safety.resolve", {
      projectId: restartedProjectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: false,
    }));
    assert.equal(deniedRecovery.ok, false, "public recovery without explicit confirmation must fail");
    assert.match(deniedRecovery.error?.message ?? "", /explicit.*confirm/i);
    assert.deepEqual(restartedDriver.getDeviceWriteBrokerStatus(), restartedStatus);
    await assert.rejects(
      preRevokeLease.dispatch(async () => undefined),
      /revok|fenc|emergency|stale|epoch/i,
      "the pre-E-stop lease must remain invalid after runtime restart and denied recovery",
    );

    const verifiedRecovery = await bounded(recoveryAdapter.handle(desktopRequest("safety.resolve", {
      projectId: restartedProjectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: true,
    })), "public verified safety recovery", 30_000);
    assert.equal(verifiedRecovery.ok, true, JSON.stringify(verifiedRecovery));
    assert.deepEqual(verifiedRecovery.payload, {
      safety: { safetyLock: false },
      runtime: { ...initializedPayload.runtime, safetyLock: false },
      verificationReadbacks: { "demo_gate.dac1": 0 },
    });
    const recoveredStatus: DesktopDeviceWriteBrokerStatus = restartedDriver.getDeviceWriteBrokerStatus();
    assert.equal(recoveredStatus.writesRevoked, false);
    assert.equal(
      recoveredStatus.normalWritesAuthorized,
      false,
      "verified safety recovery may rotate the epoch but must not restore frontend authorization",
    );
    assert.ok(recoveredStatus.epoch > restartedStatus.epoch, "verified recovery must rotate to a new auditable epoch");
    await assert.rejects(
      preRevokeLease.dispatch(async () => undefined),
      /revok|fenc|emergency|stale|epoch/i,
      "the pre-E-stop lease must remain invalid after the recovery epoch rotates",
    );
    let leaseDispatchProof = 0;
    const postRecoveryLease = restartedDriver.getDeviceWriteBroker().acquireNormalWriteLease("post-recovery-contract");
    await assert.rejects(
      postRecoveryLease.dispatch(async () => { leaseDispatchProof = 1; }),
      /authoriz|stale|fenc|frontend/i,
      "a lease issued after recovery must remain unauthorized until a fresh control frontend attests",
    );
    assert.equal(leaseDispatchProof, 0);
    const recoveryLedger = readFileSync(recoveredStatus.ledgerPath, "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord);
    assert.ok(recoveryLedger.some((entry) => (
      entry.kind === "epoch-recovered"
      && entry.operationId === operationId
      && entry.epoch === recoveredStatus.epoch
    )), "recovery must append an epoch-recovered record bound to the E-stop operation");

    phase = "fresh public control start held behind real frontend attestation";
    const recordedBroker = restartedDriver.getDeviceWriteBroker() as unknown as {
      setNormalWritesAuthorized(...args: unknown[]): Promise<DesktopDeviceWriteBrokerStatus>;
    };
    const originalSetNormalWritesAuthorized = recordedBroker.setNormalWritesAuthorized.bind(recordedBroker);
    const frontendAuthorizationCalls: unknown[][] = [];
    recordedBroker.setNormalWritesAuthorized = async (...args: unknown[]) => {
      frontendAuthorizationCalls.push(structuredClone(args));
      return await originalSetNormalWritesAuthorized(...args);
    };
    const freshStartPromise = observeRejection(recoveryAdapter.handle(desktopRequest("experiment.start", {
      projectId: restartedProjectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    })));
    const requiredEvent = await bounded(
      recoveryFrontendRequired,
      "fresh control frontend-required event",
      60_000,
    );
    assert.equal(requiredEvent.projectId, restartedProjectId);
    assert.equal(requiredEvent.experimentId, experiment.experimentId);
    assert.equal(requiredEvent.sessionId, requiredEvent.payload.sessionId);
    assert.equal(requiredEvent.payload.experimentId, experiment.experimentId);
    restartedKernelId = requiredEvent.payload.controlKernelId;
    assert.equal(restartedDriver.getDeviceWriteBrokerStatus().boundKernelId, restartedKernelId);
    assert.equal(restartedDriver.getDeviceWriteBrokerStatus().normalWritesAuthorized, false);

    phase = "real QCoDeS writer rejection before fresh frontend attestation";
    const postRecoveryLedgerStart = readFileSync(recoveredStatus.ledgerPath, "utf8")
      .trim().split("\n").filter(Boolean).length;
    const postRecoveryCode = [
      "import json, pathlib",
      "try:",
      "    demo_gate.dac1(0.25)",
      `    pathlib.Path(${JSON.stringify(postRecoveryResultPath)}).write_text(json.dumps({'status': 'accepted'}))`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(postRecoveryResultPath)}).write_text(json.dumps({'status': 'rejected', 'error': str(error)}))`,
    ].join("\n");
    postRecoveryWriter = kernelClient(
      runtimeRoot,
      restartedKernelId,
      postRecoveryCode,
      postRecoverySubmittedPath,
      `${postRecoveryResultPath}.reply`,
    );
    await waitForFile(postRecoverySubmittedPath, "post-recovery direct Jupyter submission");
    await waitForFile(postRecoveryResultPath, "post-recovery direct QCoDeS write result");
    exactDeviceGuardRejection(postRecoveryResultPath, "post-recovery direct QCoDeS write");
    const postRecoveryGuardRejections = readFileSync(recoveredStatus.ledgerPath, "utf8")
      .trim().split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord)
      .slice(postRecoveryLedgerStart)
      .filter((entry) => entry.kind === "normal-write-rejected" && entry.source === "human-jupyter");
    assert.equal(postRecoveryGuardRejections.length, 1, "the real post-recovery QCoDeS setter must append one rejection");
    assert.equal(postRecoveryGuardRejections[0]!.epoch, recoveredStatus.epoch);
    assert.match(
      postRecoveryGuardRejections[0]!.detail ?? "",
      /unauthor|revok|stale|fenc|attested control frontend/i,
      "the real Python guard ledger detail must name the generic authority failure",
    );
    assert.doesNotMatch(
      postRecoveryGuardRejections[0]!.detail ?? "",
      /Emergency Stop/i,
      "an unattested post-recovery writer must not be mislabeled as an Emergency Stop rejection",
    );

    phase = "real JupyterLab InstrMCP Playwright frontend attestation";
    browser = await chromium.launch({ headless: true });
    const recoveryPage = await browser.newPage();
    await recoveryPage.goto(labFileUrl(requiredEvent.payload.jupyterLabUrl, requiredEvent.payload.notebookPath), {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    const restoreRecoveryNotebook = await selectControlNotebookCell(recoveryPage);
    const freshStart = await bounded(freshStartPromise, "fresh frontend-attested public control start", 90_000);
    // Do not compete with the product's synchronous InstrMCP liveness challenge.
    // Verify the exact notebook independently while the marker cell remains active.
    await waitForExactControlNotebook(restartedDriver, experiment.mainNotebook);
    await restoreRecoveryNotebook();
    assert.equal(freshStart.ok, true, JSON.stringify(freshStart));
    const freshSessionId = (freshStart.payload as { session: { sessionId: string } }).session.sessionId;
    const attestedEvent = await bounded(recoveryFrontendAttested, "fresh control frontend-attested event", 15_000);
    assert.equal(attestedEvent.projectId, restartedProjectId);
    assert.equal(attestedEvent.experimentId, experiment.experimentId);
    assert.equal(attestedEvent.sessionId, freshSessionId);
    assert.deepEqual(attestedEvent.payload, {
      experimentId: experiment.experimentId,
      sessionId: freshSessionId,
      controlKernelId: restartedKernelId,
    });
    assert.deepEqual(
      (freshStart.payload as { runtime: { controlFrontend: unknown } }).runtime.controlFrontend,
      { ...requiredEvent.payload, phase: "attested" },
    );
    const attestedStatus = restartedDriver.getDeviceWriteBrokerStatus();
    assert.equal(attestedStatus.writesRevoked, false);
    assert.equal(attestedStatus.normalWritesAuthorized, true);
    assert.equal(attestedStatus.epoch, recoveredStatus.epoch);
    assert.equal(attestedStatus.boundKernelId, restartedKernelId);
    assert.ok(
      frontendAuthorizationCalls.some((args) => args.length === 1 && args[0] === false),
      "fresh control bootstrap must begin by suspending inherited frontend authorization",
    );
    assert.deepEqual(
      frontendAuthorizationCalls.filter((args) => args[0] === true),
      [[true, { expectedEpoch: recoveredStatus.epoch, expectedKernelId: restartedKernelId }]],
      "the real LocalDesktopRuntimeDriver caller must authorize exactly once with the fresh epoch and kernel generation",
    );
    const freshAttestedLease = restartedDriver.getDeviceWriteBroker().acquireNormalWriteLease("post-fresh-real-attestation-contract");
    await freshAttestedLease.dispatch(async () => { leaseDispatchProof = 1; });
    assert.equal(leaseDispatchProof, 1);

    phase = "actual QCoDeS 0.25 to zero write after fresh frontend attestation";
    const postAttestationCode = [
      "import json, pathlib",
      "try:",
      "    demo_gate.dac1(0.25)",
      "    value = demo_gate.dac1()",
      "    demo_gate.dac1(0)",
      "    zero_value = demo_gate.dac1()",
      `    pathlib.Path(${JSON.stringify(postAttestationResultPath)}).write_text(json.dumps({'status': 'accepted', 'value': value, 'zeroValue': zero_value}))`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(postAttestationResultPath)}).write_text(json.dumps({'status': 'rejected', 'error': str(error)}))`,
    ].join("\n");
    postAttestationWriter = kernelClient(
      runtimeRoot,
      restartedKernelId,
      postAttestationCode,
      postAttestationSubmittedPath,
      `${postAttestationResultPath}.reply`,
    );
    await waitForFile(postAttestationSubmittedPath, "post-attestation direct Jupyter submission");
    await waitForFile(postAttestationResultPath, "post-attestation direct QCoDeS write result");
    assert.deepEqual(JSON.parse(readFileSync(postAttestationResultPath, "utf8")), {
      status: "accepted",
      value: 0.25,
      zeroValue: 0,
    });
    const finalLedger = readFileSync(recoveredStatus.ledgerPath, "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord);
    const recoveryIndex = finalLedger.findIndex((entry) => (
      entry.kind === "epoch-recovered" && entry.epoch === recoveredStatus.epoch
    ));
    assert.ok(recoveryIndex >= 0);
    assert.ok(finalLedger.slice(recoveryIndex + 1).some((entry) => (
      entry.kind === "normal-write-accepted" && entry.source === "human-jupyter"
    )), "a real direct Jupyter/QCoDeS write must be accepted and audited only after fresh frontend attestation");

    phase = "live guarded setter cannot block independent E-stop provider abort";
    const liveSetterLedgerStart = finalLedger.length;
    const liveSetterCode = [
      "import json, pathlib, time",
      "import qdevbot_desktop_simulator as qdb_simulator",
      "qdevbot_original_request = qdb_simulator._request",
      "def qdevbot_live_setter_request(method, path, payload=None):",
      "    if method == 'POST' and isinstance(payload, dict) and float(payload.get('value', 0)) == 0.91:",
      `        pathlib.Path(${JSON.stringify(liveSetterEnteredPath)}).write_text('entered guarded original setter')`,
      `        while not pathlib.Path(${JSON.stringify(liveSetterReleasePath)}).exists(): time.sleep(0.01)`,
      "    return qdevbot_original_request(method, path, payload)",
      "qdb_simulator._request = qdevbot_live_setter_request",
      "try:",
      "    demo_gate.dac1(0.91)",
      `    pathlib.Path(${JSON.stringify(liveSetterResultPath)}).write_text(json.dumps({'status': 'accepted'}))`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(liveSetterResultPath)}).write_text(json.dumps({'status': 'rejected', 'error': str(error)}))`,
    ].join("\n");
    liveSetterWriter = kernelClient(
      runtimeRoot,
      restartedKernelId,
      liveSetterCode,
      liveSetterSubmittedPath,
      `${liveSetterResultPath}.reply`,
    );
    await waitForFile(liveSetterSubmittedPath, "live guarded setter submission");
    await waitForFile(liveSetterEnteredPath, "live guarded setter original-setter entry");
    const liveLockOwner = JSON.parse(readFileSync(restartedDriver.getDeviceWriteBroker().lockPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(Object.keys(liveLockOwner).sort(), ["acquiredAt", "operationId", "ownerPid", "schemaVersion", "token"]);
    assert.equal(liveLockOwner.schemaVersion, 1);
    assert.equal(liveLockOwner.operationId, "qcodes-set:human-jupyter");
    assert.equal(existsSync(liveSetterResultPath), false, "the normal setter must still be live inside its guarded original setter");

    let markIndependentAbortDispatched!: () => void;
    const independentAbortDispatched = new Promise<void>((resolve) => { markIndependentAbortDispatched = resolve; });
    const fetchBeforeLiveSetterStop = globalThis.fetch;
    fetchRestore = () => { globalThis.fetch = fetchBeforeLiveSetterStop; };
    let liveStopOperationId = "";
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/safety/abort")) {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) as { operationId?: string } : {};
        if (body.operationId && !liveStopOperationId) {
          liveStopOperationId = body.operationId;
          markIndependentAbortDispatched();
        }
      }
      return await fetchBeforeLiveSetterStop(input, init);
    };
    const liveSetterEmergency = recoveryAdapter.handle(desktopRequest("experiment.emergencyStop", {
      projectId: restartedProjectId,
      experimentId: experiment.experimentId,
      reason: "live guarded setter must not block independent provider abort",
    }, freshSessionId));
    await bounded(independentAbortDispatched, "independent provider abort despite live setter lock", 15_000);
    assert.match(liveStopOperationId, /^[0-9a-f-]{36}$/i);
    assert.equal(
      existsSync(restartedDriver.getDeviceWriteBroker().lockPath),
      true,
      "provider abort must dispatch while the original normal setter still owns the live epoch lock",
    );
    const ownerAtIndependentAbort = JSON.parse(
      readFileSync(restartedDriver.getDeviceWriteBroker().lockPath, "utf8"),
    ) as Record<string, unknown>;
    assert.deepEqual(ownerAtIndependentAbort, liveLockOwner);
    assert.equal(existsSync(liveSetterResultPath), false, "the live normal setter must remain unsettled at provider abort dispatch");
    const brokerAtIndependentAbort = restartedDriver.getDeviceWriteBrokerStatus();
    assert.equal(brokerAtIndependentAbort.writesRevoked, true);
    assert.equal(brokerAtIndependentAbort.normalWritesAuthorized, false);
    assert.equal(brokerAtIndependentAbort.operationId, liveStopOperationId);
    assert.doesNotThrow(
      () => process.kill(liveLockOwner.ownerPid as number, 0),
      "provider abort must not depend on killing the control kernel that owns the live setter lock first",
    );
    const liveSetterEmergencyResult = await bounded(liveSetterEmergency, "live-setter product E-stop", 60_000);
    fetchRestore();
    fetchRestore = null;
    assert.equal(liveSetterEmergencyResult.ok, true, JSON.stringify(liveSetterEmergencyResult));
    assert.deepEqual(
      (liveSetterEmergencyResult.payload as { finalReadbacks: Record<string, unknown> }).finalReadbacks,
      { "demo_gate.dac1": 0 },
    );
    restartedKernelId = null;
    let liveSetterOwnerStillRunning = true;
    try {
      process.kill(liveLockOwner.ownerPid as number, 0);
    } catch {
      liveSetterOwnerStillRunning = false;
    }
    writeFileSync(liveSetterReleasePath, "release only after final safety readback");
    if (liveSetterOwnerStillRunning) {
      await waitForFile(liveSetterResultPath, "live setter rejection after safety cleanup", 15_000);
      assert.notEqual(JSON.parse(readFileSync(liveSetterResultPath, "utf8")).status, "accepted");
    }
    const afterLiveSetterVerification = await restartedDriver.verifySafetyState(snapshot.snapshotId);
    assert.deepEqual(afterLiveSetterVerification, {
      safe: true,
      failedInstruments: [],
      readbacks: { "demo_gate.dac1": 0 },
    });
    if (existsSync(liveSetterResultPath)) {
      assert.notEqual(JSON.parse(readFileSync(liveSetterResultPath, "utf8")).status, "accepted");
    }
    const afterLiveSetterLedger = readFileSync(recoveredStatus.ledgerPath, "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord)
      .slice(liveSetterLedgerStart);
    assert.equal(afterLiveSetterLedger.some((entry) => (
      entry.kind === "normal-write-accepted" && entry.source === "human-jupyter"
    )), false, "the old live setter must never commit a normal write after final safety readback");
    assert.ok(afterLiveSetterLedger.some((entry) => (
      entry.kind === "privileged-safety-write-accepted" && entry.operationId === liveStopOperationId
    )), "the independent provider must complete its privileged safe write for the live-setter E-stop");
  } catch (error) {
    const excerpt = runtimeDiagnosticExcerpt(runtimeRoot);
    throw new Error(
      `Real device fence oracle failed during ${phase}: ${error instanceof Error ? error.message : String(error)}${excerpt ? `\nRuntime diagnostics (redacted, bounded):\n${excerpt}` : ""}`,
      { cause: error },
    );
  } finally {
    fetchRestore?.();
    lateFrontendComm?.close();
    await terminateChild(directWriter, "direct Jupyter writer").catch(() => undefined);
    await terminateChild(postRevokeDirectWriter, "post-revoke direct Jupyter writer").catch(() => undefined);
    await terminateChild(postRevokeMeasureItWriter, "post-revoke MeasureIt writer").catch(() => undefined);
    await terminateChild(postRevokeZeroDirectWriter, "post-revoke normal zero Jupyter writer").catch(() => undefined);
    await terminateChild(preRecoveryWriter, "pre-recovery restarted Jupyter writer").catch(() => undefined);
    await terminateChild(preRecoveryZeroWriter, "pre-recovery restarted normal zero writer").catch(() => undefined);
    await terminateChild(postRecoveryWriter, "post-recovery restarted Jupyter writer").catch(() => undefined);
    await terminateChild(postAttestationWriter, "post-attestation restarted Jupyter writer").catch(() => undefined);
    await terminateChild(liveSetterWriter, "live guarded setter writer").catch(() => undefined);
    await toolClient?.disconnect().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    if (restartedKernelId && restartedDriver) {
      await bounded(restartedDriver.stopKernel(restartedKernelId), "restarted control-kernel cleanup", 15_000)
        .catch(() => undefined);
    }
    if (restartedDriver) {
      await bounded(restartedDriver.stopProjectServer(), "restarted JupyterLab cleanup", 15_000)
        .catch(() => undefined);
    }
    if (kernelId) await bounded(driver.stopKernel(kernelId), "control-kernel cleanup", 15_000).catch(() => undefined);
    await bounded(driver.stopProjectServer(), "JupyterLab cleanup", 15_000).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
}

await bounded(run(), "real device fence oracle", OUTER_DEADLINE_MS);
