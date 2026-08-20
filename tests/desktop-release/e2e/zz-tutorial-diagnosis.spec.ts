import { test, expect } from "../support/native-app.js";

// Temporary diagnostic, not an oracle. Eighteen packaged suites fail on Windows
// with "Tutorial guide must appear after the packaged runtime is ready", and the
// captured page snapshot shows the Welcome screen with "Run Tutorial…" still
// collapsed. The journey guards every click with isVisible().catch(() => false),
// so a missing element and a genuine product failure are indistinguishable from
// the outside. This drives the same two clicks without the guards and reports
// what the app actually does.
test("DIAGNOSIS: what happens when Run Tutorial is clicked", async ({ qdevbotWebview }) => {
  const report: string[] = [];
  const note = (line: string) => {
    report.push(line);
    console.log(`[diagnosis] ${line}`);
  };

  note(`action-tutorial count=${await qdevbotWebview.getByTestId("action-tutorial").count()}`);
  await qdevbotWebview.getByTestId("action-tutorial").click();

  const runButton = qdevbotWebview.getByTestId("run-tutorial-button");
  await expect(runButton).toBeVisible({ timeout: 15_000 });
  note("run-tutorial-button became visible after expanding the action row");
  await runButton.click();
  note("clicked run-tutorial-button");

  const guide = qdevbotWebview.getByTestId("tutorial-guide");
  const error = qdevbotWebview.getByTestId("tutorial-error");
  const phase = qdevbotWebview.getByTestId("tutorial-phase");
  const toast = qdevbotWebview.getByTestId("toast-error");

  const deadline = Date.now() + 180_000;
  let lastPhase = "";
  while (Date.now() < deadline) {
    if (await guide.count() > 0) {
      note(`GUIDE APPEARED after ${Math.round((180_000 - (deadline - Date.now())) / 1000)}s`);
      break;
    }
    const errorText = (await error.allTextContents()).join(" | ").trim();
    if (errorText) {
      note(`tutorial-error: ${errorText}`);
      break;
    }
    const toastText = (await toast.allTextContents()).join(" | ").trim();
    if (toastText) note(`toast-error: ${toastText}`);
    const phaseText = (await phase.allTextContents()).join(" | ").trim();
    if (phaseText && phaseText !== lastPhase) {
      lastPhase = phaseText;
      note(`phase: ${phaseText}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }

  note(`final: guide=${await guide.count()} phase="${lastPhase}"`);
  note(`body text head: ${(await qdevbotWebview.locator("body").innerText()).slice(0, 600).replace(/\s+/g, " ")}`);
  console.log(`[diagnosis-report]\n${report.join("\n")}`);
});
