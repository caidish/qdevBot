import type { Frame } from "@playwright/test";
import { expect } from "@playwright/test";
import { discoverNestedJupyterLabFrame } from "./frame-discovery.js";

async function unique(frame: Frame, testId: string) {
  const locator = frame.getByTestId(testId);
  await expect(locator, `${testId} must be unique`).toHaveCount(1);
  return locator;
}

async function phase(frame: Frame, value: RegExp, timeout = 120_000) {
  await expect(await unique(frame, "tutorial-phase")).toContainText(value, { timeout });
}

export async function runTutorialToResult(qdevbot: Frame) {
  await (await unique(qdevbot, "action-tutorial")).click();
  await (await unique(qdevbot, "run-tutorial-button")).click();
  await expect(await unique(qdevbot, "tutorial-guide")).toBeVisible({ timeout: 60_000 });
  await phase(qdevbot, /sample Project is ready/i);
  await (await unique(qdevbot, "tutorial-start-control")).click();
  await phase(qdevbot, /Control is ready on the simulated Station/i, 180_000);

  const jupyter = await discoverNestedJupyterLabFrame(qdevbot, { timeoutMs: 120_000 });
  await expect(jupyter.locator("body")).toBeVisible();
  await (await unique(qdevbot, "tutorial-send-prompt")).click();
  await phase(qdevbot, /Agent published a plan|Consent is pending/i, 120_000);

  const decline = jupyter.getByRole("button", { name: "Decline", exact: true });
  const allow = jupyter.getByRole("button", { name: "Allow", exact: true });
  const alwaysAllow = jupyter.getByRole("button", { name: "Always Allow", exact: true });
  await expect(decline).toHaveCount(1, { timeout: 120_000 });
  await expect(allow).toHaveCount(1);
  await expect(alwaysAllow).toHaveCount(1);
  await phase(qdevbot, /Consent is pending/i, 60_000);
  await allow.click();

  await phase(qdevbot, /scan result is recorded with provenance/i, 180_000);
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
  await (await unique(qdevbot, "dashboard-add-toggle")).click();
  await (await unique(qdevbot, "dashboard-add-kind")).selectOption("progress");
  await (await unique(qdevbot, "dashboard-add-title")).fill("Tutorial progress");
  await (await unique(qdevbot, "dashboard-add-source")).fill(`measurement:${measurementId}`);
  await qdevbot.getByTestId("dashboard-add-form").getByRole("button", { name: "Add", exact: true }).click();
  await expect(await unique(qdevbot, "dashboard-grid")).toContainText("Tutorial progress");

  await (await unique(qdevbot, "tutorial-open-audit")).click();
  await expect(await unique(qdevbot, "audit-pane")).toBeVisible();
  await expect(await unique(qdevbot, "data-files")).toContainText(/tutorial-.*\.csv/i);
}

export async function finishTutorialRecovery(qdevbot: Frame) {
  await (await unique(qdevbot, "tutorial-demonstrate")).click();
  await phase(qdevbot, /recoverable control failure was injected/i, 60_000);
  await (await unique(qdevbot, "tutorial-recover")).click();
  await phase(qdevbot, /Runtime recovered with fresh Station evidence/i, 180_000);
  await (await unique(qdevbot, "tutorial-stop")).click();
  await phase(qdevbot, /Tutorial complete/i, 120_000);
  await expect(qdevbot.getByTestId("safety-strip")).toHaveCount(0);
}
