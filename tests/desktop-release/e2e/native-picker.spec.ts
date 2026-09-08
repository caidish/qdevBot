import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, relative, resolve } from "node:path";
import type { Locator } from "@playwright/test";
import { packagedMainProcessId, test, expect } from "../support/native-app.js";
import { cancelQdevbotNativePanel, selectInQdevbotNativePanel } from "../support/macos-native-dialog.js";

async function expectNativePath(field: Locator, expected: string): Promise<void> {
  const comparable = (value: string): string => process.platform === "win32"
    ? value.replace(/\//g, "\\").toLowerCase()
    : value;
  await expect.poll(async () => comparable(await field.inputValue())).toBe(comparable(expected));
}

test("WB-PKG-PICK-01 genuinely selects Open/New Project, driver, runtime, diagnostics, and output paths", async ({
  nativeApp,
  qdevbotWebview,
  releaseHome,
}) => {
  const pid = await packagedMainProcessId(nativeApp);

  await test.step("cancelling a real native panel preserves the exact prior state", async () => {
    await qdevbotWebview.getByTestId("action-open").click();
    const path = qdevbotWebview.getByRole("textbox", { name: "Project directory" });
    await expect(path).toHaveValue("");
    await qdevbotWebview.getByTestId("open-browse").click();
    cancelQdevbotNativePanel(pid);
    await expect(path).toHaveValue("");
    await expect(qdevbotWebview.getByTestId("active-project-card")).toHaveCount(0);
  });

  await test.step("a real native panel returns the canonical Station file", async () => {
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
    await expectNativePath(qdevbotWebview.getByRole("textbox", { name: "Station file path" }), realpathSync(stationPath));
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
      await expectNativePath(field, realpathSync(path));
    };

    await qdevbotWebview.getByTestId("action-open").click();
    await choose("open-browse", "open-project-path", openProject);
    await qdevbotWebview.getByTestId("open-project-submit").click();
    await expect(qdevbotWebview.getByTestId("init-confirm")).toContainText("Existing contents are preserved", { timeout: 180_000 });
    await qdevbotWebview.getByTestId("init-confirm-yes").click();
    await expect(qdevbotWebview.getByTestId("agent-pane")).toBeVisible({ timeout: 180_000 });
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
    await expectNativePath(diagnosticsField, join(realpathSync(diagnosticsDirectory), "qdevbot-diagnostics.json.gz"));
    await qdevbotWebview.getByTestId("settings-back").click();

    await qdevbotWebview.getByTestId("action-new").click();
    await choose("new-project-browse", "new-project-path", newProject);
    await qdevbotWebview.getByRole("textbox", { name: "New project name" }).fill("Native picker Project");
    await qdevbotWebview.getByRole("button", { name: "Review", exact: true }).click();
    await qdevbotWebview.getByTestId("new-project-confirm").click();
    await expect(qdevbotWebview.getByTestId("agent-pane")).toBeVisible({ timeout: 180_000 });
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
    const escapedTarget = mkdtempSync(join(tmpdir(), "qdevbot-picker-escape-target-"));
    mkdirSync(join(releaseHome, ".qdevbot", "workspace"), { recursive: true, mode: 0o700 });
    symlinkSync(escapedTarget, escaped, process.platform === "win32" ? "junction" : "dir");
    try {
      await qdevbotWebview.getByTestId("action-open").click();
      const field = qdevbotWebview.getByTestId("open-project-path");
      const candidates = [
        { path: parse(releaseHome).root, expected: realpathSync(parse(releaseHome).root) },
        { path: releaseHome, expected: realpathSync(releaseHome) },
        { path: join(releaseHome, ".qdevbot"), expected: realpathSync(join(releaseHome, ".qdevbot")) },
        { path: join(releaseHome, ".qdevbot", "workspace"), expected: realpathSync(join(releaseHome, ".qdevbot", "workspace")) },
        { path: escaped, expected: resolve(escaped), preserveSymlink: true },
      ];
      for (const candidate of candidates) {
        await qdevbotWebview.getByTestId("open-browse").click();
        selectInQdevbotNativePanel(pid, candidate.path, { resolveSymlinks: candidate.preserveSymlink !== true });
        await expectNativePath(field, candidate.expected);
        await qdevbotWebview.getByTestId("open-project-submit").click();
        await expect(qdevbotWebview.getByTestId("welcome-error")).toBeVisible();
        await expect(qdevbotWebview.getByTestId("active-project-card")).toHaveCount(0);
        await expectNativePath(field, candidate.expected);
      }
      expect(existsSync(join(escapedTarget, ".qdevbot")), "rejected symlink target must remain uninitialized").toBe(false);
    } finally {
      rmSync(escaped, { recursive: true, force: true });
      rmSync(escapedTarget, { recursive: true, force: true });
    }
  });
});

test("WB-PKG-STATION-01 completes the Station Assistant review and promotion journey without a terminal", async ({
  nativeApp,
  qdevbotWebview,
  releaseHome,
}) => {
  test.setTimeout(600_000);
  const pid = await packagedMainProcessId(nativeApp);
  const fixtureDirectory = join(releaseHome, "station-assistant-journey");
  const driverPath = join(fixtureDirectory, "offline_meter.py");
  mkdirSync(fixtureDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(driverPath, [
    "from qcodes.instrument import Instrument",
    "",
    "",
    "class OfflineMeter(Instrument):",
    '    """No-hardware driver used to exercise the packaged review workflow."""',
    "",
    "    def __init__(self, name, address=None, timeout=5):",
    "        super().__init__(name)",
    "        self.address = address",
    "        self.timeout = timeout",
    "        self.add_parameter('voltage')",
    "",
  ].join("\n"), { mode: 0o600 });

  await test.step("create a durable Station draft and import one real local driver file", async () => {
    await qdevbotWebview.getByTestId("action-stations").click();
    await qdevbotWebview.getByTestId("station-peer-assistant").click();
    await qdevbotWebview.getByTestId("assistant-name").fill("Packaged offline Station");
    await qdevbotWebview.getByTestId("assistant-create-draft").click();
    await expect(qdevbotWebview.getByTestId("assistant-draft-identity")).toContainText("Packaged offline Station");

    await qdevbotWebview.getByTestId("stage-open").click();
    await qdevbotWebview.getByTestId("stage-source-file").click();
    selectInQdevbotNativePanel(pid, driverPath);
    await expect(qdevbotWebview.getByTestId("stage-source-attribution")).toContainText("file offline_meter.py");
    await qdevbotWebview.getByTestId("stage-class").fill("OfflineMeter");
    await qdevbotWebview
      .getByText("Optional Driver and device details", { exact: true })
      .click();
    await expect(qdevbotWebview.getByTestId("stage-dependencies")).toBeVisible();
    await qdevbotWebview.getByTestId("stage-dependencies").fill("qcodes==0.56.0");
    await qdevbotWebview.getByTestId("stage-manufacturer").fill("QDevBot acceptance fixture");
    await qdevbotWebview.getByTestId("stage-model").fill("OFFLINE-1");
    await qdevbotWebview.getByTestId("stage-transport").selectOption("other");
    await qdevbotWebview.getByTestId("stage-submit").click();
    await expect(qdevbotWebview.getByTestId("attachment-list")).toContainText(
      "offline_meter.OfflineMeter",
      { timeout: 180_000 },
    );
  });

  await test.step("review the exact source and bind it to one structured instrument", async () => {
    await qdevbotWebview.locator('[data-testid^="attachment-review-open-"]').click();
    await expect(qdevbotWebview.getByTestId("review-source")).toContainText("class OfflineMeter");
    await expect(qdevbotWebview.getByTestId("review-source-sha")).toHaveText(/^[a-f0-9]{64}$/);
    await qdevbotWebview.getByTestId("review-confirm").click();
    await expect(qdevbotWebview.locator('[data-testid^="attachment-review-"]').filter({ hasText: "confirmed" })).toBeVisible();

    await qdevbotWebview.getByTestId("assistant-continue").click();
    await expect(qdevbotWebview.getByTestId("model-editor")).toBeVisible();
    await qdevbotWebview.getByTestId("model-inst-name").fill("meter");
    await qdevbotWebview.getByTestId("model-inst-add").click();
    await expect(qdevbotWebview.getByTestId("model-inst-meter")).toBeVisible();
    await qdevbotWebview.getByTestId("model-init-name-meter").fill("timeout");
    await qdevbotWebview.getByTestId("model-init-kind-meter").selectOption("number");
    await qdevbotWebview.getByTestId("model-init-value-meter").fill("2");
    await qdevbotWebview.getByTestId("model-init-add-meter").click();
    await expect(qdevbotWebview.getByTestId("model-init-entry-meter-timeout")).toBeVisible();
    await qdevbotWebview.getByTestId("model-param-path-meter").fill("voltage");
    await qdevbotWebview.getByTestId("model-param-label-meter").fill("Voltage");
    await qdevbotWebview.getByTestId("model-param-unit-meter").fill("V");
    await qdevbotWebview.getByTestId("model-param-add-meter").click();
    await expect(qdevbotWebview.getByTestId("model-param-entry-meter-voltage")).toBeVisible();
  });

  await test.step("inspect and explicitly review the exact packaged-runtime capability observation", async () => {
    await qdevbotWebview.getByTestId("assistant-continue").click();
    await expect(qdevbotWebview.getByTestId("capability-panel")).toBeVisible();
    await qdevbotWebview.getByTestId("capability-inspect-meter").click();
    const inventory = qdevbotWebview.getByTestId("capability-inventory-meter");
    await expect(inventory).toBeVisible({ timeout: 120_000 });
    await expect(inventory).toContainText("voltage");
    await expect(qdevbotWebview.getByTestId("capability-honesty-meter")).toContainText("trustedInventoryCompletion: false");
    await qdevbotWebview.getByTestId("capability-check-meter").check();
    await qdevbotWebview.getByTestId("capability-confirm-meter").click();
    await expect(qdevbotWebview.getByTestId("capability-reviewed-meter")).toBeVisible();
  });

  await test.step("preview, commit, promote, and retain the honest non-ready Library result", async () => {
    await qdevbotWebview.getByTestId("assistant-continue").click();
    await expect(qdevbotWebview.getByTestId("preview-panel")).toBeVisible();
    await qdevbotWebview.getByTestId("preview-generate").click();
    await expect(qdevbotWebview.getByTestId("preview-result")).toBeVisible({ timeout: 120_000 });
    await expect(qdevbotWebview.getByTestId("preview-result")).toContainText("missing-safety");
    await qdevbotWebview.getByTestId("preview-commit").click();
    await expect(qdevbotWebview.getByTestId("preview-commit-confirm")).toBeVisible();
    await qdevbotWebview.getByTestId("preview-commit-yes").click();
    await expect(qdevbotWebview.getByTestId("revision-receipt")).toBeVisible({ timeout: 120_000 });
    await qdevbotWebview.getByTestId("revision-promote").click();
    await expect(qdevbotWebview.getByTestId("promotion-evidence")).toBeVisible({ timeout: 120_000 });
    const row = qdevbotWebview.locator('[data-testid^="station-qdst_"]').filter({ hasText: "Packaged offline Station" });
    await expect(row).toBeVisible();
    await expect(row.locator('[data-testid^="station-readiness-"]')).not.toHaveText("ready");
    await expect(row).toContainText("promoted revision");
  });
});

test("WB-PKG-STATION-PACKAGE-01 completes an imported QCoDeS package-driver Station without source copying", async ({
  nativeApp,
  qdevbotWebview,
  releaseHome,
}) => {
  test.setTimeout(600_000);
  const pid = await packagedMainProcessId(nativeApp);
  const fixtureDirectory = join(releaseHome, "station-package-journey");
  const stationPath = join(fixtureDirectory, "station.yaml");
  mkdirSync(fixtureDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(stationPath, [
    "instruments:",
    "  dac:",
    "    type: qcodes.instrument_drivers.mock_instruments.MockDAC",
    "    init:",
    "      num_channels: 1",
    "",
  ].join("\n"), { mode: 0o600 });

  await test.step("import the existing Station and review the exact installed QCoDeS distribution", async () => {
    await qdevbotWebview.getByTestId("action-stations").click();
    await qdevbotWebview.getByTestId("station-peer-import").click();
    await qdevbotWebview.getByTestId("import-browse").click();
    selectInQdevbotNativePanel(pid, stationPath);
    await qdevbotWebview.getByRole("textbox", { name: "Import station name" }).fill("Packaged MockDAC Station");
    await qdevbotWebview.getByRole("button", { name: "Import", exact: true }).click();

    await expect(qdevbotWebview.getByTestId("station-assistant")).toBeVisible({ timeout: 180_000 });
    await expect(qdevbotWebview.getByTestId("imported-binding-status-dac")).toHaveText("driver needed");
    await qdevbotWebview.getByTestId("installed-package-review-open-dac").click();
    const review = qdevbotWebview.getByTestId("installed-package-review");
    await expect(review).toBeVisible({ timeout: 120_000 });
    await expect(review.getByTestId("installed-package-distribution")).toContainText("qcodes 0.56.0");
    await expect(review).toContainText("qcodes.instrument_drivers.mock_instruments.MockDAC");
    await expect(review.getByTestId("installed-package-source-preview")).toContainText("from qcodes.instrument import");
    await expect(review.getByTestId("installed-package-preview-truncated")).toBeVisible();
    await expect(review).toContainText("userDriverCodeExecuted: false");
    await review.getByTestId("installed-package-review-check").check();
    await review.getByTestId("installed-package-attach").click();
    await expect(qdevbotWebview.getByTestId("imported-binding-status-dac")).toHaveText("parameter review needed");
  });

  await test.step("inspect and explicitly review the package driver's observed parameters", async () => {
    await qdevbotWebview.getByTestId("installed-package-capability-inspect-dac").click();
    const capability = qdevbotWebview.getByTestId("installed-package-capability-dac");
    await expect(capability).toBeVisible({ timeout: 120_000 });
    await expect(capability.getByTestId("installed-package-capability-honesty-dac")).toContainText("candidatePackageCodeExecuted: true");
    await expect(capability.getByTestId("installed-package-capability-honesty-dac")).toContainText("externalIoAllowed: false");
    await expect(capability.getByTestId("installed-package-parameters-dac")).toContainText("ch01.voltage");
    await capability.getByTestId("installed-package-capability-check-dac").check();
    await capability.getByTestId("installed-package-capability-confirm-dac").click();
    await expect(qdevbotWebview.getByTestId("imported-binding-status-dac")).toHaveText("driver ready");
    await expect(qdevbotWebview.getByTestId("assistant-import-migration-status")).toContainText("ready");
  });

  await test.step("prepare, commit, and promote the immutable package-backed Station revision", async () => {
    await qdevbotWebview.getByTestId("assistant-continue").click();
    await expect(qdevbotWebview.getByTestId("model-editor")).toBeVisible();
    await qdevbotWebview.getByTestId("assistant-continue").click();
    await expect(qdevbotWebview.getByTestId("capability-package-reviewed-dac")).toBeVisible();
    await expect(qdevbotWebview.getByTestId("capability-progress")).toContainText("1 of 1 instruments reviewed");
    await qdevbotWebview.getByTestId("assistant-continue").click();
    await expect(qdevbotWebview.getByTestId("preview-panel")).toBeVisible();
    await qdevbotWebview.getByTestId("preview-generate").click();
    await expect(qdevbotWebview.getByTestId("preview-result")).toBeVisible({ timeout: 120_000 });
    await expect(qdevbotWebview.getByTestId("preview-result")).toContainText("missing-safety");
    await expect(qdevbotWebview.locator('[data-testid^="preview-package-binding-"]')).toContainText("qcodes==0.56.0");
    await qdevbotWebview.getByTestId("preview-commit").click();
    await expect(qdevbotWebview.getByTestId("preview-commit-confirm")).toBeVisible();
    await qdevbotWebview.getByTestId("preview-commit-yes").click();
    await expect(qdevbotWebview.getByTestId("revision-receipt")).toBeVisible({ timeout: 120_000 });
    await expect(qdevbotWebview.locator('[data-testid^="revision-package-binding-"]')).toContainText("qcodes==0.56.0");
    await qdevbotWebview.getByTestId("revision-promote").click();
    await expect(qdevbotWebview.getByTestId("promotion-evidence")).toBeVisible({ timeout: 120_000 });
    await expect(qdevbotWebview.locator('[data-testid^="promotion-package-driver-"]')).toContainText("qcodes 0.56.0");
    const row = qdevbotWebview.locator('[data-testid^="station-qdst_"]').filter({ hasText: "Packaged MockDAC Station" });
    await expect(row).toBeVisible();
    await expect(row.locator('[data-testid^="station-readiness-"]')).not.toHaveText("ready");
    await expect(row.locator('[data-testid^="station-package-driver-"]')).toContainText("qcodes 0.56.0");
  });
});
