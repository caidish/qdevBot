import type { Frame, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { discoverNestedJupyterLabFrame } from "./frame-discovery.js";
import { NATIVE_SAFETY_SELECTORS } from "./primary-workbench.js";

async function unique(frame: Frame, testId: string) {
  const locator = frame.getByTestId(testId);
  await expect(locator, `${testId} must be unique`).toHaveCount(1);
  return locator;
}

async function phase(frame: Frame, value: RegExp, timeout = 120_000) {
  const phaseText = await unique(frame, "tutorial-phase");
  const errors = frame.getByTestId("toast-error");
  await expect.poll(async () => {
    const messages = (await errors.allTextContents()).map((message) => message.trim()).filter(Boolean);
    if (messages.length > 0) throw new Error(`Tutorial step failed: ${messages.join(" | ")}`);
    return (await phaseText.innerText()).trim();
  }, {
    message: `Tutorial phase must match ${value}`,
    timeout,
  }).toMatch(value);
}

async function tutorialFailureDiagnostic(qdevbot: Frame, jupyter: Frame): Promise<string> {
  const text = async (locator: ReturnType<Frame["locator"]>): Promise<string[]> => (
    await locator.allTextContents().catch(() => [])
  ).map((value) => value.trim()).filter(Boolean);
  const toolHeaders = qdevbot.locator(".qdb-tool-head");
  for (let index = 0; index < await toolHeaders.count(); index += 1) {
    const header = toolHeaders.nth(index);
    if (await header.getAttribute("aria-expanded") === "false") await header.click().catch(() => undefined);
  }
  const diagnostic = {
    phase: (await qdevbot.getByTestId("tutorial-phase").allTextContents().catch(() => [])).map((value) => value.trim()),
    agentError: await text(qdevbot.getByTestId("agent-error")),
    agentStream: await text(qdevbot.getByTestId("agent-stream")),
    toolInputs: await text(qdevbot.locator("[data-testid^='tool-input-']")),
    toolOutputs: await text(qdevbot.locator("[data-testid^='tool-output-']")),
    notebookCells: await text(jupyter.locator(".jp-NotebookPanel .jp-Cell-inputArea")),
    notebookOutputs: await text(jupyter.locator(".jp-NotebookPanel .jp-OutputArea-output")),
    notebookErrors: await text(jupyter.locator(".jp-NotebookPanel .jp-OutputArea-output[data-mime-type='application/vnd.jupyter.stderr'], .jp-NotebookPanel .jp-OutputArea-error")),
    dialogs: await text(jupyter.locator(".jp-Dialog")),
  };
  return JSON.stringify(diagnostic, null, 2);
}

async function tutorialResultPhase(frame: Frame, timeout: number): Promise<void> {
  const phaseText = await unique(frame, "tutorial-phase");
  let completedWithoutEvidenceAt: number | null = null;
  await expect.poll(async () => {
    const current = (await phaseText.innerText()).trim();
    if (/scan result is recorded with provenance/i.test(current)) return current;
    const agentFinished = await frame.getByTestId("send-button").count() === 1;
    if (!agentFinished) {
      completedWithoutEvidenceAt = null;
      return current;
    }
    completedWithoutEvidenceAt ??= Date.now();
    if (Date.now() - completedWithoutEvidenceAt >= 15_000) {
      throw new Error("Agent turn completed without publishing the Tutorial measurement and output evidence");
    }
    return current;
  }, {
    message: "Tutorial must record the scan result before the Agent turn finishes",
    timeout,
  }).toMatch(/scan result is recorded with provenance/i);
}

async function waitForTutorialGuide(frame: Frame) {
  const guide = frame.getByTestId("tutorial-guide");
  const error = frame.getByTestId("tutorial-error");
  await expect.poll(async () => {
    if (await error.isVisible().catch(() => false)) {
      throw new Error(`Tutorial creation failed: ${(await error.innerText()).trim()}`);
    }
    return guide.count();
  }, {
    message: "Tutorial guide must appear after the packaged runtime is ready",
    timeout: 180_000,
  }).toBe(1);
  await expect(guide).toBeVisible();
  return guide;
}

export async function startControlWithIdentityConsent(qdevbot: Frame): Promise<void> {
  await qdevbot.getByTestId("exp-start-control").click();
  const startDialog = qdevbot.getByTestId("control-start-confirm");
  const switchDialog = qdevbot.getByTestId("switch-control-confirm");
  await expect(startDialog.or(switchDialog)).toBeVisible();
  if (await startDialog.isVisible()) {
    await qdevbot.getByTestId("control-identity-consent").check();
    await qdevbot.getByTestId("control-start-yes").click();
    return;
  }
  await qdevbot.getByTestId("switch-identity-consent").check();
  await qdevbot.getByTestId("switch-control-yes").click();
}

export async function ensureActiveTutorialControl(qdevbot: Frame): Promise<{ sessionId: string }> {
  const safetyStrip = qdevbot.getByTestId("safety-strip");
  if (!await safetyStrip.isVisible().catch(() => false)) {
    if (await qdevbot.getByTestId("active-project-card").isVisible().catch(() => false)) {
      await qdevbot.getByTestId("return-active-project").click();
    }
    if (!await qdevbot.getByTestId("exp-start-control").isVisible().catch(() => false)) {
      const existingExperiment = qdevbot.locator('button[data-testid^="experiment-"]:not([data-testid="experiment-create"])').first();
      if (await existingExperiment.isVisible().catch(() => false)) await existingExperiment.click();
    }
    if (await qdevbot.getByTestId("experiment-current").getByText("no Station snapshot", { exact: true }).isVisible().catch(() => false)) {
      await qdevbot.getByTestId("nav-close-project").click();
      await expect(qdevbot.getByTestId("action-tutorial")).toBeVisible();
    }
    const tutorialGuide = qdevbot.getByTestId("tutorial-guide");
    const tutorialResume = qdevbot.getByTestId("tutorial-resume");
    if (await qdevbot.getByTestId("action-tutorial").isVisible().catch(() => false)) {
      await qdevbot.getByTestId("action-tutorial").click();
    }
    if (await qdevbot.getByTestId("run-tutorial-button").isVisible().catch(() => false)) {
      await qdevbot.getByTestId("run-tutorial-button").click();
    }
    await expect.poll(async () =>
      await tutorialGuide.isVisible().catch(() => false)
        || await safetyStrip.isVisible().catch(() => false), {
      timeout: 180_000,
      message: "Tutorial guide or active control did not become visible",
    }).toBe(true);
    if (!await safetyStrip.isVisible().catch(() => false)) {
      const initialStart = qdevbot.getByTestId("tutorial-start-control");
      await expect.poll(async () =>
        await tutorialResume.isVisible().catch(() => false)
          || await initialStart.isVisible().catch(() => false), {
        timeout: 30_000,
        message: "Tutorial resume or initial start action did not become visible",
      }).toBe(true);
      if (await tutorialResume.isVisible().catch(() => false)) {
        await tutorialResume.click();
      } else {
        await phase(qdevbot, /sample Project is ready/i);
        await initialStart.click();
        await phase(qdevbot, /Control is ready on the simulated Station/i, 180_000);
      }
    }
  }
  await expect.poll(async () => {
    const errors = (await qdevbot.getByTestId("toast-error").allTextContents())
      .map((message) => message.trim())
      .filter(Boolean);
    if (errors.length > 0) throw new Error(`Control Session recovery failed: ${errors.join(" | ")}`);
    return qdevbot.getByTestId("safety-strip").isVisible().catch(() => false);
  }, {
    message: "Recovered control Session must expose the authoritative safety strip",
    timeout: 180_000,
  }).toBe(true);
  const sessionId = (await qdevbot.getByTestId("session-id").innerText()).trim();
  if (!sessionId) throw new Error("Active tutorial control did not expose a Session ID");
  return { sessionId };
}

/** Opens the Tutorial's sample Project without starting control (no Experiment holds control afterwards). */
export async function openTutorialProject(qdevbot: Frame): Promise<void> {
  if (!await qdevbot.getByTestId("run-tutorial-button").isVisible().catch(() => false)) {
    await (await unique(qdevbot, "action-tutorial")).click();
  }
  await (await unique(qdevbot, "run-tutorial-button")).click();
  await waitForTutorialGuide(qdevbot);
  await phase(qdevbot, /sample Project is ready/i);
}

export async function runTutorialToResult(qdevbot: Frame, agentTimeoutMs = 120_000) {
  // The preceding Skip/show-again journey deliberately leaves the Tutorial
  // panel expanded. Opening the flow must therefore be idempotent: clicking
  // an already-expanded action row would close the panel we need.
  if (!await qdevbot.getByTestId("run-tutorial-button").isVisible().catch(() => false)) {
    await (await unique(qdevbot, "action-tutorial")).click();
  }
  await (await unique(qdevbot, "run-tutorial-button")).click();
  await waitForTutorialGuide(qdevbot);
  await phase(qdevbot, /sample Project is ready/i);
  await (await unique(qdevbot, "tutorial-start-control")).click();
  await phase(qdevbot, /Control is ready on the simulated Station/i, 180_000);

  return ensureTutorialResult(qdevbot, agentTimeoutMs);
}

export async function ensureTutorialResult(qdevbot: Frame, agentTimeoutMs = 120_000) {
  await ensureActiveTutorialControl(qdevbot);
  await qdevbot.page().bringToFront();
  const iframe = qdevbot.getByTestId("jupyter-iframe");
  if (!await iframe.isVisible().catch(() => false)) {
    const expand = await unique(qdevbot, "notebook-expand");
    await expect(expand).toContainText(/Expand JupyterLab|Show control notebook/i);
    await expand.click();
  }
  await expect(iframe).toBeVisible({ timeout: 120_000 });
  const jupyter = await discoverNestedJupyterLabFrame(qdevbot, { timeoutMs: 120_000 });
  await expect(jupyter.locator("body")).toBeAttached();
  const phaseText = (await (await unique(qdevbot, "tutorial-phase")).innerText()).trim();
  if (/Control is ready on the simulated Station/i.test(phaseText)) {
    await (await unique(qdevbot, "tutorial-send-prompt")).click();
    await phase(qdevbot, /Agent published a plan|Consent is pending/i, agentTimeoutMs);
  }

  if (/Agent published a plan|Consent is pending/i.test((await (await unique(qdevbot, "tutorial-phase")).innerText()).trim())) {
    const decline = jupyter.getByRole("button", { name: "Decline", exact: true });
    const allow = jupyter.getByRole("button", { name: "Allow", exact: true });
    const alwaysAllow = jupyter.getByRole("button", { name: "Always Allow", exact: true });
    await expect(decline).toHaveCount(1, { timeout: 120_000 });
    await expect(allow).toHaveCount(1);
    await expect(alwaysAllow).toHaveCount(1);
    await phase(qdevbot, /Consent is pending/i, 60_000);
    await allow.click();
    try {
      await tutorialResultPhase(qdevbot, Math.max(180_000, agentTimeoutMs));
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nTutorial runtime diagnostic:\n${await tutorialFailureDiagnostic(qdevbot, jupyter)}`);
    }
  } else {
    await phase(qdevbot, /scan result is recorded with provenance|Tutorial complete/i, 180_000);
  }
  await (await unique(qdevbot, "tutorial-details")).click();
  await expect(await unique(qdevbot, "tutorial-detail-output-relative")).toBeVisible();
  await expect(await unique(qdevbot, "tutorial-detail-output-sha256")).toHaveText(/^[a-f0-9]{64}$/);
  await expect(await unique(qdevbot, "tutorial-detail-notebook-sha256")).toHaveText(/^[a-f0-9]{64}$/);
  const measurementId = (await (await unique(qdevbot, "tutorial-detail-measurementId")).textContent())?.trim();
  if (!measurementId) throw new Error("Tutorial result did not expose its authoritative measurement ID");
  return { jupyter, measurementId };
}

export async function inspectTutorialOutputs(qdevbot: Frame, measurementId: string) {
  await (await unique(qdevbot, "toggle-instrument-window")).click();
  await expect(await unique(qdevbot, "instrument-window")).toBeVisible();
  await expect(await unique(qdevbot, "instrument-demo_gate")).toBeVisible();
  await expect(await unique(qdevbot, "reading-demo_gate-dac1")).toBeVisible();

  const openDashboard = qdevbot.getByTestId("tutorial-open-dashboard");
  await expect(openDashboard).toHaveCount(1);
  await openDashboard.click();
  await expect(await unique(qdevbot, "dashboard-window")).toBeVisible();
  const automaticDashboard = await unique(qdevbot, "dashboard-grid");
  await expect(automaticDashboard).toContainText("Measurement progress");
  await expect(await unique(qdevbot, "card-automatic-progress")).toContainText(/100%|completed/i);
  await (await unique(qdevbot, "dashboard-add-toggle")).click();
  await (await unique(qdevbot, "dashboard-add-kind")).selectOption("progress");
  await (await unique(qdevbot, "dashboard-add-title")).fill("Tutorial progress");
  await (await unique(qdevbot, "dashboard-source-measurement")).selectOption(measurementId);
  const addForm = qdevbot.getByTestId("dashboard-add-form");
  await expect(addForm.getByTestId("dashboard-add-title")).toHaveValue("Tutorial progress");
  await expect(addForm.getByTestId("dashboard-source-measurement")).toHaveValue(measurementId);
  await addForm.getByRole("button", { name: "Add", exact: true }).click();
  await expect(addForm).toHaveCount(0);
  await expect(await unique(qdevbot, "dashboard-grid")).toContainText("Tutorial progress");

  await (await unique(qdevbot, "tutorial-open-audit")).click();
  await expect(await unique(qdevbot, "audit-pane")).toBeVisible();
  await expect(await unique(qdevbot, "data-files")).toContainText(/tutorial-.*\.csv/i);
}

export async function finishTutorialRecovery(qdevbot: Frame, appWindow: Page) {
  await (await unique(qdevbot, "tutorial-demonstrate")).click();
  await phase(qdevbot, /recoverable control failure was injected/i, 60_000);
  await (await unique(qdevbot, "tutorial-recover")).click();
  await phase(qdevbot, /Runtime recovered with fresh Station evidence/i, 180_000);
  await (await unique(qdevbot, "tutorial-stop")).click();
  await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeFocused();
  await appWindow.locator(NATIVE_SAFETY_SELECTORS.stop).click();
  await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.stopDialog)).toBeVisible();
  await appWindow.getByRole("button", { name: /Stop and run safety finalization/i }).click();
  await phase(qdevbot, /Tutorial complete/i, 120_000);
  await expect(qdevbot.getByTestId("safety-strip")).toHaveCount(0);
}
