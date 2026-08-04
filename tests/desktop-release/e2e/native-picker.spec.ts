import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test, expect } from "../support/native-app.js";
import { cancelQdevbotNativePanel, selectInQdevbotNativePanel } from "../support/macos-native-dialog.js";

test("WB-PKG-PICK-01 genuinely selects Open/New Project, driver, runtime, diagnostics, and output paths", async ({
  nativeApp,
  qdevbotWebview,
  releaseHome,
}) => {
  const pid = nativeApp.process().pid;

  await test.step("cancelling a real macOS panel preserves the exact prior state", async () => {
    await qdevbotWebview.getByTestId("action-open").click();
    const path = qdevbotWebview.getByRole("textbox", { name: "Project directory" });
    await expect(path).toHaveValue("");
    await qdevbotWebview.getByTestId("open-browse").click();
    cancelQdevbotNativePanel(pid);
    await expect(path).toHaveValue("");
    await expect(qdevbotWebview.getByTestId("active-project-card")).toHaveCount(0);
  });

  await test.step("a real macOS panel returns the canonical Station file", async () => {
    const stationDirectory = join(releaseHome, "picker-fixtures");
    mkdirSync(stationDirectory, { recursive: true, mode: 0o700 });
    const stationPath = join(stationDirectory, "station.yaml");
    writeFileSync(
      stationPath,
      "instruments:\n  mock_dac:\n    type: qcodes.instrument_drivers.mock_instruments.MockDAC\n    init:\n      num_channels: 1\n",
      { mode: 0o600 },
    );
    await qdevbotWebview.getByTestId("action-stations").click();
    await qdevbotWebview.getByTestId("station-peer-import").click();
    await qdevbotWebview.getByTestId("import-browse").click();
    selectInQdevbotNativePanel(pid, stationPath);
    await expect(qdevbotWebview.getByRole("textbox", { name: "Station file path" })).toHaveValue(realpathSync(stationPath));
    await qdevbotWebview.getByRole("textbox", { name: "Endpoint name" }).fill("Native picker endpoint");
    await qdevbotWebview.getByRole("textbox", { name: "Endpoint URL" }).fill("http://192.168.1.20:3000");
    await qdevbotWebview.getByRole("button", { name: "Add endpoint", exact: true }).click();
    const endpointRow = qdevbotWebview.getByRole("button", { name: "Native picker endpoint", exact: true });
    const endpointErrors = qdevbotWebview.getByTestId("toast-error");
    await expect(endpointRow.or(endpointErrors).first()).toBeVisible();
    if (await endpointErrors.count()) throw new Error((await endpointErrors.allInnerTexts()).join("\n"));
    await expect(endpointRow).toBeVisible();
  });

  await test.step("every product-owned path family exposes a native browse action", async () => {
    await qdevbotWebview.getByTestId("action-stations").click();
    await qdevbotWebview.getByTestId("action-new").click();
    await expect(qdevbotWebview.getByTestId("new-project-browse")).toHaveRole("button");
    await qdevbotWebview.getByTestId("open-settings").click();
    for (const id of ["runtime-location-browse", "diagnostics-export-browse"]) {
      await expect(qdevbotWebview.getByTestId(id), `${id} must launch IFileDialogService`).toHaveRole("button");
    }
    await qdevbotWebview.getByTestId("settings-back").click();
  });

  await test.step("Open/New Project, driver, runtime, diagnostics, and output all use genuine selection", async () => {
    const fixtures = join(releaseHome, "native-picker-all-families");
    const openProject = join(fixtures, "open-project");
    const newProject = join(fixtures, "new-project");
    const runtime = join(fixtures, "runtime-env");
    const diagnosticsDirectory = join(fixtures, "diagnostics-output");
    const output = join(fixtures, "external.csv");
    const driver = join(fixtures, "driver.py");
    for (const directory of [fixtures, openProject, newProject, runtime, diagnosticsDirectory]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const preservedFile = join(openProject, "existing-lab-notes.txt");
    writeFileSync(preservedFile, "preserve this existing content\n", { mode: 0o600 });
    for (const [path, contents] of [[output, "x,y\n1,2\n"], [driver, "from qcodes import Instrument\n"]]) {
      writeFileSync(path, contents, { mode: 0o600 });
    }

    const choose = async (buttonId: string, fieldId: string, path: string) => {
      const field = qdevbotWebview.getByTestId(fieldId);
      const before = await field.inputValue();
      await qdevbotWebview.getByTestId(buttonId).click();
      cancelQdevbotNativePanel(pid);
      await expect(field).toHaveValue(before);
      await qdevbotWebview.getByTestId(buttonId).click();
      selectInQdevbotNativePanel(pid, path);
      await expect(field).toHaveValue(realpathSync(path));
    };

    await qdevbotWebview.getByTestId("action-open").click();
    await choose("open-browse", "open-project-path", openProject);
    await qdevbotWebview.getByTestId("open-project-submit").click();
    await expect(qdevbotWebview.getByTestId("init-confirm")).toContainText("Existing contents are preserved");
    await qdevbotWebview.getByTestId("init-confirm-yes").click();
    await expect(qdevbotWebview.getByTestId("agent-pane")).toBeVisible();
    expect(readFileSync(preservedFile, "utf8")).toBe("preserve this existing content\n");
    for (const path of ["experiments", "data", "artifacts", ".qdevbot/project.json"]) {
      expect(existsSync(join(openProject, path)), `${path} must be initialized without replacing existing content`).toBe(true);
    }
    await qdevbotWebview.getByTestId("nav-close-project").click();
    await expect(qdevbotWebview.getByTestId("action-new")).toBeEnabled();
    await qdevbotWebview.getByTestId("action-new").click();
    await choose("new-project-browse", "new-project-path", newProject);
    await qdevbotWebview.getByTestId("action-stations").click();
    await qdevbotWebview.getByTestId("station-peer-assistant").click();
    await qdevbotWebview.getByTestId("assistant-name").fill("Native picker Station");
    await qdevbotWebview.getByTestId("assistant-create-draft").click();
    await expect(qdevbotWebview.getByTestId("assistant-draft-identity")).toBeVisible();
    await qdevbotWebview.getByTestId("stage-open").click();
    const driverInput = qdevbotWebview.getByTestId("stage-source-file");
    await driverInput.click();
    selectInQdevbotNativePanel(pid, driver);
    await expect(qdevbotWebview.getByTestId("stage-source")).toHaveValue(/from qcodes import Instrument/);
    await expect(qdevbotWebview.getByTestId("stage-source-attribution")).toContainText("file driver.py");
    await qdevbotWebview.getByTestId("open-settings").click();
    await choose("runtime-location-browse", "runtime-location-path", runtime);
    const diagnosticsField = qdevbotWebview.getByTestId("diagnostics-export-path");
    await qdevbotWebview.getByTestId("diagnostics-export-browse").click();
    cancelQdevbotNativePanel(pid);
    await expect(diagnosticsField).toHaveValue("");
    await qdevbotWebview.getByTestId("diagnostics-export-browse").click();
    selectInQdevbotNativePanel(pid, diagnosticsDirectory);
    await expect(diagnosticsField).toHaveValue(`${realpathSync(diagnosticsDirectory)}/qdevbot-diagnostics.json.gz`);
    await qdevbotWebview.getByTestId("settings-back").click();

    await qdevbotWebview.getByTestId("action-new").click();
    await choose("new-project-browse", "new-project-path", newProject);
    await qdevbotWebview.getByRole("textbox", { name: "New project name" }).fill("Native picker Project");
    await qdevbotWebview.getByRole("button", { name: "Review", exact: true }).click();
    await qdevbotWebview.getByTestId("new-project-confirm").click();
    await expect(qdevbotWebview.getByTestId("agent-pane")).toBeVisible();
    await qdevbotWebview.getByTestId("exp-new").click();
    await qdevbotWebview.getByTestId("exp-create-name").fill("Picker Experiment");
    const endpointOption = qdevbotWebview
      .getByTestId("exp-create-station")
      .locator("option")
      .filter({ hasText: "Native picker endpoint" });
    const endpointStationId = await endpointOption.getAttribute("value");
    expect(endpointStationId).toBeTruthy();
    await qdevbotWebview.getByTestId("exp-create-station").selectOption(endpointStationId!);
    await qdevbotWebview.getByTestId("exp-create-submit").click();
    await expect(qdevbotWebview.getByTestId("experiment-current")).toContainText("Picker Experiment");
    await qdevbotWebview.getByTestId("tab-audit").click();
    await choose("external-data-browse", "external-data-path", output);
    const crumb = (await qdevbotWebview.getByTestId("topbar-crumb").innerText()).trim();
    const separator = crumb.lastIndexOf(" — ");
    if (separator < 0) throw new Error(`Tutorial Project crumb does not expose its canonical path: ${crumb}`);
    const projectPath = crumb.slice(separator + 3);
    const projectOutput = join(projectPath, "data", "native-picker-output.csv");
    mkdirSync(join(projectPath, "data"), { recursive: true, mode: 0o700 });
    writeFileSync(projectOutput, "x,y\n1,2\n", { mode: 0o600 });
    const outputField = qdevbotWebview.getByTestId("output-path");
    await qdevbotWebview.getByTestId("record-output-browse").click();
    cancelQdevbotNativePanel(pid);
    await expect(outputField).toHaveValue("");
    await qdevbotWebview.getByTestId("record-output-browse").click();
    selectInQdevbotNativePanel(pid, projectOutput);
    await expect(outputField).toHaveValue(relative(projectPath, projectOutput));
    await qdevbotWebview.getByTestId("nav-close-project").click();
    await expect(qdevbotWebview.getByTestId("action-open")).toBeEnabled();
  });

  await test.step("root, HOME, private state, legacy workspace, and escaped symlinks are rejected without mutation", async () => {
    const escaped = join(releaseHome, "escaped-link");
    mkdirSync(join(releaseHome, ".qdevbot", "workspace"), { recursive: true, mode: 0o700 });
    symlinkSync("/private/etc", escaped);
    await qdevbotWebview.getByTestId("action-open").click();
    const field = qdevbotWebview.getByTestId("open-project-path");
    for (const candidate of ["/", releaseHome, join(releaseHome, ".qdevbot"), join(releaseHome, ".qdevbot", "workspace"), escaped]) {
      await qdevbotWebview.getByTestId("open-browse").click();
      selectInQdevbotNativePanel(pid, candidate);
      const canonicalCandidate = realpathSync(candidate);
      await expect(field).toHaveValue(canonicalCandidate);
      await qdevbotWebview.getByTestId("open-project-submit").click();
      await expect(qdevbotWebview.getByTestId("welcome-error")).toBeVisible();
      await expect(qdevbotWebview.getByTestId("active-project-card")).toHaveCount(0);
      await expect(field).toHaveValue(canonicalCandidate);
    }
  });
});
