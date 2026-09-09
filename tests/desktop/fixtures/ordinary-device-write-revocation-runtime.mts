import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import type {
  DesktopDeviceWriteBrokerStatus,
  DesktopDeviceWriteLedgerRecord,
} from "../../../src/desktop/device-write-broker.js";
import { DesktopLifecycleSupervisor } from "../../../src/desktop/lifecycle-supervisor.js";
import { LocalDesktopRuntimeDriver } from "../../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../../src/desktop/project-store.js";
import { DesktopStationRegistry } from "../../../src/desktop/station-registry.js";
import { simulatedStationControlDescriptor } from "../../../src/desktop/simulated-station-provider.js";
import { suitePython } from "../suite-python.js";

const PYTHON = suitePython();
const OUTER_DEADLINE_MS = 90_000;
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
  while (!existsSync(path)) {
    if (Date.now() - startedAt >= timeoutMs) throw new Error(`${label} did not appear within ${timeoutMs}ms.`);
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
    const fileChangedDialog = page.getByRole("dialog", { name: /^File Changed / });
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

function kernelClient(
  runtimeRoot: string,
  kernelId: string,
  code: string,
  submittedPath: string,
  replyPath: string,
): ChildProcess {
  const script = [
    "import json, pathlib, queue, sys, time",
    "from jupyter_client import BlockingKernelClient",
    "runtime_root, kernel_id, code, submitted_path, reply_path = sys.argv[1:]",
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
    "        pathlib.Path(reply_path).write_text(json.dumps(reply.get('content', {})))",
    "        break",
    "    else: raise RuntimeError('direct Jupyter write did not settle')",
    "finally:",
    "    client.stop_channels()",
  ].join("\n");
  return spawn(PYTHON, ["-c", script, runtimeRoot, kernelId, code, submittedPath, replyPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
}

function readLedger(path: string): DesktopDeviceWriteLedgerRecord[] {
  const text = readFileSync(path, "utf8").trim();
  return text.length === 0
    ? []
    : text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as DesktopDeviceWriteLedgerRecord);
}

async function run(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-ordinary-device-revocation-"));
  const projectPath = join(root, "project");
  const runtimeRoot = join(root, "runtime");
  const authorizedSubmittedPath = join(root, "authorized-write-submitted");
  const authorizedResultPath = join(root, "authorized-write-result.json");
  const revokedSubmittedPath = join(root, "ordinary-revoked-write-submitted");
  const revokedResultPath = join(root, "ordinary-revoked-write-result.json");
  let browser: Browser | null = null;
  let authorizedWriter: ChildProcess | null = null;
  let revokedWriter: ChildProcess | null = null;
  let kernelId: string | null = null;
  let restoreFetch: (() => void) | null = null;
  let releaseFinalization: (() => void) | null = null;
  let stopPromise: Promise<Awaited<ReturnType<DesktopLifecycleSupervisor["stopExperiment"]>>> | null = null;
  let phase = "runtime setup";

  const store = DesktopProjectStore.create(projectPath, "Ordinary device revocation integration");
  const registry = new DesktopStationRegistry(join(root, "stations"));
  const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
  const experiment = store.createExperiment({ name: "Ordinary revocation", stationId: station.stationId });
  const driver = new LocalDesktopRuntimeDriver({
    pythonPath: PYTHON,
    runtimeRoot,
    startTimeoutMs: RUNTIME_START_TIMEOUT_MS,
  });
  const lifecycle = new DesktopLifecycleSupervisor(store, driver);
  const snapshot = registry.snapshot(store.projectPath, station.stationId, driver.getRuntimeIdentity());
  store.freezeExperimentStation(experiment.experimentId, snapshot.snapshotId);

  try {
    phase = "real JupyterLab and attested control-kernel startup";
    const opened = await lifecycle.openProject();
    assert.equal(opened.projectServer, "ready");
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const startPromise = observeRejection(lifecycle.startExperiment({
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      profile: "measurement",
    }));
    const requiredFrontend = await waitForRequiredControlFrontend(lifecycle);
    await page.goto(labFileUrl(requiredFrontend.jupyterLabUrl, requiredFrontend.notebookPath), {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    const restoreControlNotebook = await selectControlNotebookCell(page);
    const started = await bounded(startPromise, "attested control start", 90_000);
    await restoreControlNotebook();
    const control = started.runtime.controlFrontend;
    assert.ok(control && control.phase === "attested", "the real frontend must positively attest before ordinary revocation");
    kernelId = control.controlKernelId;
    const broker = driver.getDeviceWriteBroker();
    const authorizedStatus = driver.getDeviceWriteBrokerStatus();
    assert.equal(authorizedStatus.writesRevoked, false);
    assert.equal(authorizedStatus.normalWritesAuthorized, true);
    assert.equal(authorizedStatus.boundKernelId, kernelId);

    let leaseCommitCount = 0;
    const authorizedLease = broker.acquireNormalWriteLease("ordinary-revocation-real-lease");
    await authorizedLease.dispatch(async () => { leaseCommitCount += 1; });
    assert.equal(leaseCommitCount, 1, "the real broker lease must commit while the frontend is attested");

    phase = "positively authorized real Jupyter QCoDeS write";
    const authorizedCode = [
      "import json, pathlib",
      "try:",
      "    demo_gate.dac1(0.25)",
      "    observed = demo_gate.dac1()",
      `    pathlib.Path(${JSON.stringify(authorizedResultPath)}).write_text(json.dumps({'status': 'accepted', 'observedValue': observed}))`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(authorizedResultPath)}).write_text(json.dumps({'status': 'rejected', 'error': str(error)}))`,
    ].join("\n");
    authorizedWriter = kernelClient(
      runtimeRoot,
      kernelId,
      authorizedCode,
      authorizedSubmittedPath,
      `${authorizedResultPath}.reply`,
    );
    await waitForFile(authorizedSubmittedPath, "authorized Jupyter submission");
    await waitForFile(authorizedResultPath, "authorized QCoDeS result");
    assert.deepEqual(JSON.parse(readFileSync(authorizedResultPath, "utf8")), {
      status: "accepted",
      observedValue: 0.25,
    });
    assert.ok(readLedger(authorizedStatus.ledgerPath).some((entry) => (
      entry.kind === "normal-write-accepted"
      && entry.source === "human-jupyter"
      && entry.epoch === authorizedStatus.epoch
    )), "the pre-revocation real QCoDeS setter must be positively audited");

    phase = "runtime-generated ordinary Stop revocation barrier";
    const originalFetch = globalThis.fetch;
    restoreFetch = () => { globalThis.fetch = originalFetch; };
    let markFinalizationDispatched!: () => void;
    const finalizationDispatched = new Promise<void>((resolve) => { markFinalizationDispatched = resolve; });
    const finalizationMayProceed = new Promise<void>((resolve) => { releaseFinalization = resolve; });
    let ordinaryOperationId = "";
    let statusAtFinalizationDispatch: DesktopDeviceWriteBrokerStatus | null = null;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/v1/safety/finalize")) {
        const body = typeof init?.body === "string" ? JSON.parse(init.body) as { operationId?: string } : {};
        if (body.operationId) {
          assert.equal(ordinaryOperationId, "", "ordinary Stop must dispatch exactly one safety-finalization request");
          ordinaryOperationId = body.operationId;
          statusAtFinalizationDispatch = driver.getDeviceWriteBrokerStatus();
          markFinalizationDispatched();
          await finalizationMayProceed;
        }
      }
      return await originalFetch(input, init);
    };
    stopPromise = lifecycle.stopExperiment(experiment.experimentId, "user");
    await bounded(finalizationDispatched, "ordinary safety-finalization dispatch", 30_000);
    assert.match(
      ordinaryOperationId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      "ordinary Stop must generate its own exact canonical randomUUID identity",
    );
    assert.deepEqual({
      writesRevoked: statusAtFinalizationDispatch?.writesRevoked,
      normalWritesAuthorized: statusAtFinalizationDispatch?.normalWritesAuthorized,
      operationId: statusAtFinalizationDispatch?.operationId,
    }, {
      writesRevoked: true,
      normalWritesAuthorized: false,
      operationId: ordinaryOperationId,
    });
    const persistedSafety = JSON.parse(readFileSync(join(projectPath, ".qdevbot", "safety-state.json"), "utf8")) as {
      pendingOperation?: { operationId?: unknown; kind?: unknown };
    };
    assert.deepEqual(persistedSafety.pendingOperation, {
      operationId: ordinaryOperationId,
      kind: "safety-finalization",
      stationSnapshotId: snapshot.snapshotId,
      startedAt: (persistedSafety.pendingOperation as Record<string, unknown>).startedAt,
    }, "the revocation must belong to ordinary safety finalization, not Emergency Stop");

    phase = "real lease and QCoDeS setter rejection under ordinary revocation";
    const leaseError = await authorizedLease.dispatch(async () => { leaseCommitCount += 1; }).then(
      () => "fulfilled",
      (error: unknown) => error instanceof Error ? error.message : String(error),
    );
    assert.match(leaseError, /revok|stale|fenc/i);
    assert.equal(leaseCommitCount, 1, "the real lease dispatch must not commit after ordinary revocation");
    const ledgerStart = readLedger(authorizedStatus.ledgerPath).length;
    const revokedCode = [
      "import json, pathlib",
      "try:",
      "    demo_gate.dac1(0.75)",
      `    pathlib.Path(${JSON.stringify(revokedResultPath)}).write_text(json.dumps({'status': 'accepted', 'observedValue': demo_gate.dac1()}))`,
      "except Exception as error:",
      `    pathlib.Path(${JSON.stringify(revokedResultPath)}).write_text(json.dumps({'status': 'rejected', 'error': str(error), 'observedValue': demo_gate.dac1()}))`,
    ].join("\n");
    revokedWriter = kernelClient(
      runtimeRoot,
      kernelId,
      revokedCode,
      revokedSubmittedPath,
      `${revokedResultPath}.reply`,
    );
    await waitForFile(revokedSubmittedPath, "ordinary-revoked Jupyter submission");
    await waitForFile(revokedResultPath, "ordinary-revoked QCoDeS result");
    const guardResult = JSON.parse(readFileSync(revokedResultPath, "utf8")) as {
      status?: unknown;
      error?: unknown;
      observedValue?: unknown;
    };
    assert.equal(guardResult.status, "rejected", "the real QCoDeS guard must reject after ordinary revocation");
    assert.equal(guardResult.observedValue, 0.25, "the ordinary-revoked QCoDeS setter must not commit");
    assert.equal(typeof guardResult.error, "string", "the real QCoDeS guard must expose its error");
    assert.match(guardResult.error, /unauthor|revok|stale|fenc/i);
    const ordinaryGuardRejections = readLedger(authorizedStatus.ledgerPath)
      .slice(ledgerStart)
      .filter((entry) => entry.kind === "normal-write-rejected" && entry.source === "human-jupyter");
    assert.equal(
      ordinaryGuardRejections.length,
      1,
      "the real ordinary-revoked QCoDeS setter must append exactly one new human-jupyter rejection",
    );
    assert.equal(ordinaryGuardRejections[0]!.operationId, ordinaryOperationId);
    const ledgerDetail = ordinaryGuardRejections[0]!.detail ?? "";
    assert.deepEqual({
      guardContainsExactOperationId: guardResult.error.includes(ordinaryOperationId),
      guardMentionsEmergencyStop: /Emergency Stop/i.test(guardResult.error),
      ledgerDetailContainsExactOperationId: ledgerDetail.includes(ordinaryOperationId),
      ledgerDetailMentionsEmergencyStop: /Emergency Stop/i.test(ledgerDetail),
    }, {
      guardContainsExactOperationId: true,
      guardMentionsEmergencyStop: false,
      ledgerDetailContainsExactOperationId: true,
      ledgerDetailMentionsEmergencyStop: false,
    }, "ordinary revocation must preserve exact operation identity without inventing Emergency Stop");

    phase = "real ordinary safety finalization completion";
    releaseFinalization();
    releaseFinalization = null;
    const stopped = await bounded(stopPromise, "ordinary Stop completion", 60_000);
    stopPromise = null;
    assert.equal(stopped.operationId, ordinaryOperationId);
    assert.equal(stopped.session.status, "stopped");
    kernelId = null;
  } catch (error) {
    const excerpt = runtimeDiagnosticExcerpt(runtimeRoot);
    throw new Error(
      `Real ordinary revocation oracle failed during ${phase}: ${error instanceof Error ? error.message : String(error)}${excerpt ? `\nRuntime diagnostics (redacted, bounded):\n${excerpt}` : ""}`,
      { cause: error },
    );
  } finally {
    releaseFinalization?.();
    restoreFetch?.();
    await stopPromise?.catch(() => undefined);
    await terminateChild(authorizedWriter, "authorized Jupyter writer").catch(() => undefined);
    await terminateChild(revokedWriter, "ordinary-revoked Jupyter writer").catch(() => undefined);
    await browser?.close().catch(() => undefined);
    if (kernelId) await bounded(driver.stopKernel(kernelId), "control-kernel cleanup", 15_000).catch(() => undefined);
    await bounded(driver.stopProjectServer(), "JupyterLab cleanup", 15_000).catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
}

await bounded(run(), "real ordinary device revocation oracle", OUTER_DEADLINE_MS);
