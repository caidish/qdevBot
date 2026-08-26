import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Frame, Locator, Page } from "@playwright/test";
import { discoverPrimaryWorkbenchFrame } from "../support/frame-discovery.js";
import { test, expect } from "../support/native-app.js";
import { ensureActiveTutorialControl, ensureTutorialResult, inspectTutorialOutputs } from "../support/tutorial-journey.js";
import { DesktopProjectStore } from "../../../src/desktop/project-store.js";

const EXPECTED_FORMS = [
  "experiment-create", "model-add-form", "driver-stage-form", "assistant-create-form", "assistant-resume-form",
  "record-output-form", "builder-form", "open-project-form", "new-project-form", "import-station-form",
  "endpoint-form", "dashboard-template-form", "dashboard-add-form", "save-provider-form", "diagnostics-export-form",
] as const;

const EXPECTED_METHOD: Record<(typeof EXPECTED_FORMS)[number], string | null> = {
  "open-project-form": "project.open",
  "new-project-form": null,
  "import-station-form": "station.import",
  "endpoint-form": "station.endpoint.add",
  "builder-form": "station.draft.validate",
  "assistant-create-form": "station.assistant.draft.save",
  "assistant-resume-form": "station.assistant.candidate.get",
  "driver-stage-form": "station.assistant.driver.attachment.stage",
  "model-add-form": null,
  "save-provider-form": "config.saveProvider",
  "diagnostics-export-form": "diagnostics.export",
  "experiment-create": "experiment.create",
  "record-output-form": "data.output.record",
  "dashboard-template-form": "dashboard.template.save",
  "dashboard-add-form": null,
};

async function installNavigationRecorder(page: Page, frame: Frame, captureMessages = false): Promise<Frame> {
  if (captureMessages) {
    await page.addInitScript(() => {
      const scope = globalThis as typeof globalThis & {
        acquireVsCodeApi?: () => {
          postMessage(message: unknown, transfer?: readonly Transferable[]): unknown;
          setState(state: unknown): unknown;
          getState(): unknown;
        };
        __qdevbotCspMessages?: unknown[];
      };
      let acquire = scope.acquireVsCodeApi;
      const wrap = () => {
        if (!acquire) throw new Error("Code OSS WebView API was not installed before acquisition.");
        const api = acquire();
        return Object.freeze({
          postMessage(message: unknown, transfer?: readonly Transferable[]) {
            (scope.__qdevbotCspMessages ??= []).push(message);
            return api.postMessage(message, transfer);
          },
          setState(state: unknown) { return api.setState(state); },
          getState() { return api.getState(); },
        });
      };
      Object.defineProperty(scope, "acquireVsCodeApi", {
        configurable: true,
        get: () => wrap,
        set: (value) => { acquire = value; },
      });
    });
    await page.reload({ waitUntil: "domcontentloaded", timeout: 120_000 });
    frame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 120_000 });
  }
  await frame.evaluate(() => {
    const scope = globalThis as typeof globalThis & {
      __qdevbotCspMessages?: unknown[];
      __qdevbotCspResponses?: unknown[];
      __qdevbotCspViolations?: Array<Record<string, string>>;
      __qdevbotCspStyles?: Record<string, Array<{ before: string | null; after: string | null }>>;
    };
    scope.__qdevbotCspViolations = [];
    scope.__qdevbotCspResponses = [];
    scope.__qdevbotCspMessages = [];
    addEventListener("message", (event) => {
      const message = event.data as { channel?: unknown };
      if (message?.channel === "desktop-response") scope.__qdevbotCspResponses!.push(message);
    });
    addEventListener("securitypolicyviolation", (event) => scope.__qdevbotCspViolations!.push({
      effectiveDirective: event.effectiveDirective,
      blockedURI: event.blockedURI,
      disposition: event.disposition,
      sourceFile: event.sourceFile,
    }));
    scope.__qdevbotCspStyles = {};
    const styleKind = (element: Element): string | null => {
      if (element.classList.contains("qdb-split-left")) return "split-left";
      if (element.classList.contains("qdb-split-right")) return "split-right";
      if (element.classList.contains("qdb-float")) return "floating-window";
      if (element.classList.contains("qdb-heatmap")) return "dashboard-heatmap-grid";
      if (element.classList.contains("qdb-heatmap-cell")) return "dashboard-heatmap-cell";
      if (element.classList.contains("qdb-progress-fill")) {
        return element.closest('[data-testid="setup-progress"]') ? "runtime-setup-progress" : "dashboard-progress";
      }
      return null;
    };
    const record = (element: Element, before: string | null) => {
      const kind = styleKind(element);
      if (!kind) return;
      (scope.__qdevbotCspStyles![kind] ??= []).push({ before, after: element.getAttribute("style") });
    };
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === "attributes" && mutation.target instanceof Element) record(mutation.target, mutation.oldValue);
        for (const added of mutation.addedNodes) {
          if (!(added instanceof Element)) continue;
          if (added.hasAttribute("style")) record(added, null);
          for (const element of added.querySelectorAll("[style]")) record(element, null);
        }
      }
    });
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"], attributeOldValue: true });
  });
  return frame;
}

async function sendHarnessCommand(frame: Frame, command: string) {
  const input = frame.getByTestId("composer-input");
  await expect(frame.getByTestId("send-button")).toBeVisible({ timeout: 120_000 });
  await input.fill(command);
  await frame.getByTestId("send-button").click();
  await expect(input).toHaveValue("", { timeout: 120_000 });
}

type FormValues = {
  releaseHome: string;
  stationPath: string;
  draftId: string | null;
  measurementId: string | null;
  outputRelativePath: string | null;
  provider: { name: string; baseUrl: string; apiKey: string; defaultModel: string; effort: string };
  openPaths: Record<"button" | "enter", string>;
  newParent: string;
  diagnosticsPaths: Record<"button" | "enter", string>;
};

async function fillForm(
  form: Locator,
  formId: (typeof EXPECTED_FORMS)[number],
  values: FormValues,
  activation: "button" | "enter",
): Promise<void> {
  for (const input of await form.locator("input:not([type=hidden]):not([type=file]):not([disabled]),textarea:not([disabled])").all()) {
    const type = await input.getAttribute("type");
    if (type === "checkbox" || type === "radio") {
      if (!await input.isChecked()) await input.check();
    }
    else {
      const testId = await input.getAttribute("data-testid");
      const label = `${await input.getAttribute("aria-label") ?? ""} ${await input.getAttribute("placeholder") ?? ""}`;
      const suffix = `${activation}-${Date.now().toString(36)}`;
      const value = formId === "experiment-create" && testId === "exp-create-name" ? `CSP Experiment ${suffix}`
        : formId === "experiment-create" && testId === "exp-create-notebook" ? `csp-${activation}.ipynb`
        : formId === "save-provider-form" && /^Provider$/i.test(label.trim()) ? values.provider.name
        : formId === "save-provider-form" && /Base URL/i.test(label) ? values.provider.baseUrl
          : formId === "save-provider-form" && /API key/i.test(label) ? values.provider.apiKey
            : formId === "save-provider-form" && testId === "settings-model-select" ? values.provider.defaultModel
      : formId === "assistant-resume-form" ? values.draftId ?? "missing-draft-id"
          : formId === "open-project-form" ? values.openPaths[activation]
            : formId === "new-project-form" && /directory/i.test(label) ? values.newParent
              : formId === "import-station-form" && /path/i.test(label) ? values.stationPath
                : formId === "record-output-form" ? values.outputRelativePath ?? "missing-output-path"
                  : formId === "diagnostics-export-form" ? values.diagnosticsPaths[activation]
                    : formId === "dashboard-add-form" && /source/i.test(label) ? `measurement:${values.measurementId ?? "missing"}`
        : testId === "stage-source" ? [
        "from qcodes.instrument import Instrument",
        "",
        "class CspInstrument(Instrument):",
        "    def __init__(self, name, address=None):",
        "        super().__init__(name)",
        "        self.address = address",
        "        self.add_parameter('reading')",
        "",
      ].join("\n")
        : testId === "stage-dependencies" ? "qcodes==0.56.0"
          : testId === "stage-firmware" ? "1.0"
            : testId === "stage-protocol" ? "SCPI"
              : testId === "stage-manual" ? "https://example.invalid/csp-1"
                : testId === "stage-sdk-distribution" ? "qcodes"
                  : testId === "stage-sdk-module" ? "qcodes"
                    : testId === "stage-sdk-version" ? "0.56.0"
                      : testId === "stage-sdk-docrefs" ? "https://example.invalid/qcodes"
                        : testId === "model-inst-name" ? `csp_${activation}_${Date.now().toString(36)}`
          : testId === "model-inst-address" ? "TCPIP0::127.0.0.1::INSTR"
            : testId === "model-inst-port" ? "5025"
                        : /module name/i.test(label) ? "csp_driver"
          : /class name/i.test(label) ? "CspInstrument"
            : /manufacturer/i.test(label) ? "QDevBot"
              : /device model/i.test(label) ? "CSP-1"
                : /url/i.test(label) ? "http://127.0.0.1:43123"
                : /path|directory/i.test(label) ? join(values.releaseHome, "csp-form-paths", suffix)
                  : /output/i.test(label) ? "data/tutorial.csv"
                    : /yaml/i.test(label) ? "instruments: {}"
                      : `QDevBot CSP ${suffix}`;
      await input.fill(value);
    }
  }
  for (const select of await form.locator("select:not([disabled])").all()) {
    const options = await select.locator("option:not([disabled])").evaluateAll((nodes) => nodes.map((node) => (node as HTMLOptionElement).value).filter(Boolean));
    if (options.length === 0) throw new Error(`${formId}/${activation} rendered a required select without a selectable value`);
    const testId = await select.getAttribute("data-testid");
    const desired = formId === "save-provider-form" && testId === "settings-effort-select" ? values.provider.effort
        : formId === "driver-stage-form" && testId === "stage-target" && activation === "enter" && options.length > 1 ? options[1]!
        : options[0]!;
    if (!options.includes(desired)) throw new Error(`${formId}/${activation} cannot select required value ${desired}`);
    await select.selectOption(desired);
  }
}

function messageMethod(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.method === "string") return record.method;
  return messageMethod(record.request) ?? messageMethod(record.payload) ?? messageMethod(record.message);
}

function messageRequestId(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.requestId === "string") return record.requestId;
  return messageRequestId(record.request) ?? messageRequestId(record.response) ?? messageRequestId(record.payload) ?? messageRequestId(record.message);
}

function successfulResponse(value: unknown, requestId: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const response = record.response;
  return record.channel === "desktop-response" && Boolean(response && typeof response === "object"
    && (response as Record<string, unknown>).requestId === requestId
    && (response as Record<string, unknown>).ok === true
    && (response as Record<string, unknown>).payload !== undefined);
}

type LocalMutationSnapshot = {
  newProjectReviews: number;
  modelInstruments: number;
  dashboardCards: number;
};

async function localMutationSnapshot(frame: Frame): Promise<LocalMutationSnapshot> {
  return {
    newProjectReviews: await frame.getByTestId("new-project-review").count(),
    modelInstruments: await frame.getByTestId("model-instruments").locator(":scope > li").count(),
    dashboardCards: await frame.getByTestId("dashboard-grid").locator(":scope > *").count(),
  };
}

function expectedLocalDelta(
  id: (typeof EXPECTED_FORMS)[number],
  before: LocalMutationSnapshot,
): LocalMutationSnapshot {
  return {
    newProjectReviews: before.newProjectReviews + (id === "new-project-form" ? 1 : 0),
    modelInstruments: before.modelInstruments + (id === "model-add-form" ? 1 : 0),
    dashboardCards: before.dashboardCards + (id === "dashboard-add-form" ? 1 : 0),
  };
}

async function exerciseForm(
  page: Page,
  frame: Frame,
  id: (typeof EXPECTED_FORMS)[number],
  locate: (activation: "button" | "enter") => Promise<Locator>,
  values: FormValues,
  restore: (activation: "button" | "enter") => Promise<void> = async () => undefined,
): Promise<void> {
  for (const activation of ["button", "enter"] as const) {
    const form = await locate(activation);
    await expect(form, `${id} must be a real rendered form for ${activation}`).toHaveCount(1);
    await expect(form).toHaveAttribute("data-testid", id);
    await expect(form).toBeVisible();
    await fillForm(form, id, values, activation);
    const submit = form.locator('button[type="submit"],input[type="submit"]').first();
    await expect(submit).toBeVisible();
    await expect(submit, `${id}/${activation} must be ready before submission`).toBeEnabled();
    const beforeMutation = await localMutationSnapshot(frame);
    const topBefore = await page.evaluate(() => ({ url: location.href }));
    const before = await frame.evaluate(() => {
    const scope = globalThis as typeof globalThis & { __qdevbotCspMessages?: unknown[]; __qdevbotCspResponses?: unknown[]; __qdevbotCspUnload?: number };
    const sentinel = crypto.randomUUID();
    document.documentElement.dataset.qdevbotFormSentinel = sentinel;
    scope.__qdevbotCspUnload = 0;
    addEventListener("beforeunload", () => { scope.__qdevbotCspUnload = (scope.__qdevbotCspUnload ?? 0) + 1; }, { once: true });
    return {
      url: location.href,
      sentinel,
      messages: scope.__qdevbotCspMessages?.length ?? 0,
      responses: scope.__qdevbotCspResponses?.length ?? 0,
    };
    });
    if (activation === "button") await submit.click();
    else {
      const input = form.locator("input:not([type=hidden]):not([type=file]):not([disabled]),textarea:not([disabled])").first();
      await expect(input, `${id} must expose an implicit-submit field`).toBeVisible();
      await input.press("Enter");
    }
    const expectedMethod = EXPECTED_METHOD[id];
    let requestId: string | null = null;
    if (expectedMethod) {
      await expect.poll(async () => frame.evaluate(({ messageBaseline, expected }) => {
        const messages = (globalThis as typeof globalThis & { __qdevbotCspMessages?: unknown[] }).__qdevbotCspMessages ?? [];
        const methodOf = (value: unknown): string | null => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return null;
          const record = value as Record<string, unknown>;
          if (typeof record.method === "string") return record.method;
          return methodOf(record.request) ?? methodOf(record.payload) ?? methodOf(record.message);
        };
        return messages.slice(messageBaseline).filter((message) => methodOf(message) === expected).length;
      }, { messageBaseline: before.messages, expected: expectedMethod }), `${id}/${activation} expected exactly one RPC`).toBe(1);
      requestId = await frame.evaluate(({ messageBaseline, expected }) => {
        const messages = (globalThis as typeof globalThis & { __qdevbotCspMessages?: unknown[] }).__qdevbotCspMessages ?? [];
        const methodOf = (value: unknown): string | null => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return null;
          const record = value as Record<string, unknown>;
          if (typeof record.method === "string") return record.method;
          return methodOf(record.request) ?? methodOf(record.payload) ?? methodOf(record.message);
        };
        const requestIdOf = (value: unknown): string | null => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return null;
          const record = value as Record<string, unknown>;
          if (typeof record.requestId === "string") return record.requestId;
          return requestIdOf(record.request) ?? requestIdOf(record.payload) ?? requestIdOf(record.message);
        };
        return requestIdOf(messages.slice(messageBaseline).find((message) => methodOf(message) === expected));
      }, { messageBaseline: before.messages, expected: expectedMethod });
      if (!requestId) throw new Error(`${id}/${activation} emitted no identified request`);
      await expect.poll(async () => frame.evaluate(({ responseBaseline, expectedRequestId }) => {
        const responses = (globalThis as typeof globalThis & { __qdevbotCspResponses?: unknown[] }).__qdevbotCspResponses ?? [];
        const matching = responses.slice(responseBaseline).filter((value) => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return false;
          const response = (value as Record<string, unknown>).response;
          return (value as Record<string, unknown>).channel === "desktop-response" && Boolean(response && typeof response === "object"
            && (response as Record<string, unknown>).requestId === expectedRequestId);
        });
        const failure = matching.find((value) => ((value as Record<string, unknown>).response as Record<string, unknown>).ok === false);
        if (failure) {
          const response = (failure as Record<string, unknown>).response as Record<string, unknown>;
          throw new Error(`Backend rejected the form request: ${JSON.stringify(response.error ?? null)}`);
        }
        return matching.filter((value) => {
          const response = (value as Record<string, unknown>).response as Record<string, unknown>;
          return response.ok === true && response.payload !== undefined;
        }).length;
      }, { responseBaseline: before.responses, expectedRequestId: requestId }), `${id}/${activation} backend success response`).toBe(1);
    } else {
      await expect.poll(async () => await localMutationSnapshot(frame), `${id}/${activation} expected one exact local mutation and no unrelated local side effect`).toEqual(expectedLocalDelta(id, beforeMutation));
    }
    await frame.waitForTimeout(300);
    const after = await frame.evaluate(({ messageBaseline, responseBaseline }) => {
      const scope = globalThis as typeof globalThis & { __qdevbotCspMessages?: unknown[]; __qdevbotCspResponses?: unknown[]; __qdevbotCspUnload?: number };
      return {
        url: location.href,
        sentinel: document.documentElement.dataset.qdevbotFormSentinel,
        messages: (scope.__qdevbotCspMessages ?? []).slice(messageBaseline),
        responses: (scope.__qdevbotCspResponses ?? []).slice(responseBaseline),
        unloads: scope.__qdevbotCspUnload ?? 0,
      };
    }, { messageBaseline: before.messages, responseBaseline: before.responses });
    const topAfter = await page.evaluate(() => ({ url: location.href }));
    expect(after).toMatchObject({ url: before.url, sentinel: before.sentinel, unloads: 0 });
    // Chromium history.length is joint-session history: nested Jupyter frames
    // may add entries while resolving workspace and document URLs. Prove that
    // neither the WebApp nor its Code OSS host navigated by checking both URLs,
    // the live-document sentinel, and the beforeunload recorder instead.
    expect(topAfter.url).toBe(topBefore.url);
    if (expectedMethod) {
      expect(after.messages.map(messageMethod).filter((method) => method === expectedMethod), `${id}/${activation} expected RPC count`).toHaveLength(1);
      expect(after.messages.map(messageRequestId).filter((candidate) => candidate === requestId), `${id}/${activation} exact request identity`).toHaveLength(1);
      expect(after.responses.filter((message) => successfulResponse(message, requestId!)), `${id}/${activation} exact successful response`).toHaveLength(1);
      expect(await localMutationSnapshot(frame), `${id}/${activation} RPC form must not also perform any tracked local-only mutation`).toEqual(beforeMutation);
      await expect(frame.getByTestId("settings-error")).toHaveCount(0);
      await expect(frame.getByTestId("settings-form-error")).toHaveCount(0);
    } else {
      expect(after.messages, `${id}/${activation} local form must emit zero RPC or host messages`).toEqual([]);
      expect(after.responses, `${id}/${activation} local form must receive zero host responses`).toEqual([]);
      expect(await localMutationSnapshot(frame), `${id}/${activation} expected one exact local mutation and no unrelated local side effect`).toEqual(expectedLocalDelta(id, beforeMutation));
    }
    await restore(activation);
  }
}

test.describe.serial("shipped CSP product journeys", () => {
  test("WB-CSP-PKG-01 updates all seven shipped dynamic style attributes with zero violations", async ({ appWindow, qdevbotWebview }) => {
    const violations: string[] = [];
    appWindow.on("console", (message) => { if (/Content Security Policy|Refused to apply|Refused to execute/i.test(message.text())) violations.push(message.text()); });
    qdevbotWebview = await installNavigationRecorder(appWindow, qdevbotWebview);

    await qdevbotWebview.getByTestId("open-settings").click();
    const repair = qdevbotWebview.getByTestId("managed-repair");
    if (await repair.isVisible()) {
      await repair.click();
      await qdevbotWebview.getByTestId("managed-repair-confirm").click();
    } else {
      await qdevbotWebview.getByTestId("managed-install").click();
    }
    await expect(qdevbotWebview.getByTestId("setup-progress").locator(".qdb-progress-fill[style]")).toBeVisible({ timeout: 60_000 });
    await expect(qdevbotWebview.getByTestId("managed-state")).toHaveText(/ready/i, { timeout: 180_000 });
    await qdevbotWebview.getByTestId("settings-back").click();

    const { measurementId } = await ensureTutorialResult(qdevbotWebview);
    await inspectTutorialOutputs(qdevbotWebview, measurementId);

    const splitLeft = qdevbotWebview.locator(".qdb-split-left");
    const splitRight = qdevbotWebview.locator(".qdb-split-right");
    const beforeSplit = [await splitLeft.getAttribute("style"), await splitRight.getAttribute("style")];
    await qdevbotWebview.getByTestId("split-divider").press("ArrowRight");
    expect([await splitLeft.getAttribute("style"), await splitRight.getAttribute("style")]).not.toEqual(beforeSplit);

    const floating = qdevbotWebview.getByTestId("dashboard-window");
    const beforeFloat = await floating.getAttribute("style");
    const head = qdevbotWebview.getByTestId("dashboard-window-head");
    const box = await head.boundingBox();
    if (!box) throw new Error("Dashboard header has no layout box");
    await head.dispatchEvent("pointerdown", { pointerId: 1, clientX: box.x + 20, clientY: box.y + 10 });
    await head.dispatchEvent("pointermove", { pointerId: 1, clientX: box.x + 60, clientY: box.y + 30 });
    await head.dispatchEvent("pointerup", { pointerId: 1, clientX: box.x + 60, clientY: box.y + 30 });
    expect(await floating.getAttribute("style")).not.toBe(beforeFloat);

    await qdevbotWebview.getByTestId("dashboard-add-toggle").click();
    await qdevbotWebview.getByTestId("dashboard-add-kind").selectOption("map-2d");
    await qdevbotWebview.getByTestId("dashboard-add-title").fill("CSP map");
    await qdevbotWebview.getByTestId("dashboard-source-measurement").selectOption(measurementId);
    await qdevbotWebview.getByTestId("dashboard-add-form").getByRole("button", { name: "Add", exact: true }).click();
    await qdevbotWebview.getByTestId("dashboard-add-toggle").click();
    await qdevbotWebview.getByTestId("dashboard-add-kind").selectOption("progress");
    await qdevbotWebview.getByTestId("dashboard-add-title").fill("CSP progress");
    await qdevbotWebview.getByTestId("dashboard-source-measurement").selectOption(measurementId);
    await qdevbotWebview.getByTestId("dashboard-add-form").getByRole("button", { name: "Add", exact: true }).click();
    await expect(qdevbotWebview.locator(".qdb-heatmap[style]")).toBeVisible();
    await expect(qdevbotWebview.locator(".qdb-heatmap-cell[style]").first()).toBeVisible();
    await expect(qdevbotWebview.locator(".qdb-progress-fill[style]").first()).toBeVisible();

    expect(violations).toEqual([]);
    const dynamicStyles = await qdevbotWebview.evaluate(() => {
      const scope = globalThis as typeof globalThis & {
        __qdevbotCspStyles?: Record<string, Array<{ before: string | null; after: string | null }>>;
        __qdevbotCspViolations?: unknown[];
      };
      return { styles: scope.__qdevbotCspStyles ?? {}, violations: scope.__qdevbotCspViolations ?? [] };
    });
    expect(Object.keys(dynamicStyles.styles).sort()).toEqual([
      "dashboard-heatmap-cell", "dashboard-heatmap-grid", "dashboard-progress", "floating-window",
      "runtime-setup-progress", "split-left", "split-right",
    ].sort());
    for (const [kind, mutations] of Object.entries(dynamicStyles.styles)) {
      expect(mutations.length, `${kind} must update under the shipped policy`).toBeGreaterThan(0);
      expect(mutations.some((entry) => entry.before !== entry.after), `${kind} mutation must change the style value`).toBe(true);
    }
    expect(dynamicStyles.violations).toEqual([]);
    await qdevbotWebview.getByTestId("nav-close-project").click();
    await qdevbotWebview.getByTestId("close-stop-close").click();
    await expect(qdevbotWebview.getByTestId("action-open")).toBeEnabled({ timeout: 180_000 });
  });

  test("WB-CSP-PKG-02 exercises all fifteen valid forms by button and Enter with exactly one mutation or RPC", async ({ appWindow, qdevbotWebview, releaseHome, releaseModel }) => {
    expect(releaseModel?.kind).toBe("deterministic");
    const formPaths = join(releaseHome, "csp-form-paths");
    mkdirSync(formPaths, { recursive: true, mode: 0o700 });
    const openPaths = {
      button: join(formPaths, "open-button"),
      enter: join(formPaths, "open-enter"),
    };
    DesktopProjectStore.create(openPaths.button, "CSP Open Button");
    DesktopProjectStore.create(openPaths.enter, "CSP Open Enter");
    const stationPath = join(formPaths, "station.yaml");
    writeFileSync(stationPath, [
      "instruments:",
      "  dmm:",
      "    type: qcodes.instrument_drivers.mock_instruments.DummyInstrument",
      "    init:",
      "      gates: [gate]",
      "      name: dmm",
      "",
    ].join("\n"), { mode: 0o600 });
    const modelConfigPath = join(releaseHome, ".qdevbot", "config", "model.json");
    const modelConfig = JSON.parse(readFileSync(modelConfigPath, "utf8")) as {
      defaultModel: string;
      thinkingLevel: string;
      providers: Record<string, { baseUrl?: string; apiKey: string }>;
    };
    const providerName = modelConfig.defaultModel.split("/", 1)[0]!;
    const provider = modelConfig.providers[providerName];
    if (!provider?.baseUrl || !provider.apiKey || modelConfig.defaultModel !== `openai/${releaseModel!.model}`) {
      throw new Error("native-simulated-csp did not provision a complete reversible deterministic provider");
    }
    qdevbotWebview = await installNavigationRecorder(appWindow, qdevbotWebview, true);
    const observed = new Set<string>();
    const values: FormValues = {
      releaseHome,
      stationPath,
      draftId: null,
      measurementId: null,
      outputRelativePath: null,
      provider: {
        name: providerName,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        defaultModel: modelConfig.defaultModel,
        effort: modelConfig.thinkingLevel,
      },
      openPaths,
      newParent: formPaths,
      diagnosticsPaths: {
        button: join(formPaths, "diagnostics-button.json.gz"),
        enter: join(formPaths, "diagnostics-enter.json.gz"),
      },
    };
    const exercise = async (
      id: (typeof EXPECTED_FORMS)[number],
      locate: (activation: "button" | "enter") => Promise<Locator> = async () => qdevbotWebview.getByTestId(id),
      restore?: (activation: "button" | "enter") => Promise<void>,
    ) => {
      await exerciseForm(appWindow, qdevbotWebview, id, locate, values, restore);
      observed.add(id);
    };

    await qdevbotWebview.getByTestId("action-open").click();
    await exercise("open-project-form", async () => qdevbotWebview.getByTestId("open-project-form"), async () => {
      await qdevbotWebview.getByTestId("nav-close-project").click();
      await expect(qdevbotWebview.getByTestId("action-open")).toBeEnabled({ timeout: 120_000 });
      await qdevbotWebview.getByTestId("action-open").click();
    });
    await qdevbotWebview.getByTestId("action-new").click();
    await exercise("new-project-form", async () => qdevbotWebview.getByTestId("new-project-form"), async () => {
      await qdevbotWebview.getByTestId("new-project-back").click();
    });
    await qdevbotWebview.getByTestId("action-stations").click();
    await qdevbotWebview.getByTestId("station-peer-import").click(); await exercise("import-station-form", async () => qdevbotWebview.getByTestId("import-station-form"));
    await exercise("endpoint-form", async () => qdevbotWebview.getByTestId("endpoint-form"));
    await qdevbotWebview.getByTestId("advanced-builder").click(); await exercise("builder-form", async () => qdevbotWebview.getByTestId("builder-form"));
    const openStationAssistant = async () => {
      const assistant = qdevbotWebview.getByTestId("station-assistant");
      if (await assistant.count() === 0) {
        await qdevbotWebview.getByTestId("station-peer-assistant").click();
      }
      await expect(assistant).toBeVisible();
      if (await qdevbotWebview.getByTestId("assistant-create-form").count() === 0) {
        await qdevbotWebview.getByTestId("assistant-step-draft").click();
      }
      await expect(qdevbotWebview.getByTestId("assistant-create-form")).toBeVisible();
    };
    await openStationAssistant();
    if (await qdevbotWebview.getByTestId("assistant-draft-identity").count() > 0) {
      await qdevbotWebview.getByTestId("assistant-reset").click();
      await expect(qdevbotWebview.getByTestId("assistant-draft-identity")).toHaveCount(0);
    }
    await exercise("assistant-create-form", undefined, async (activation) => {
      if (activation !== "button") return;
      await qdevbotWebview.getByTestId("assistant-exit").click();
      await expect(qdevbotWebview.getByTestId("station-assistant")).toHaveCount(0);
      await openStationAssistant();
    });
    values.draftId = (await qdevbotWebview.getByTestId("assistant-draft-identity").locator("code").innerText()).trim();
    await exercise("assistant-resume-form", async () => {
      if (await qdevbotWebview.getByTestId("assistant-resume-form").count() === 0) {
        await qdevbotWebview.getByTestId("assistant-step-draft").click();
      }
      const details = qdevbotWebview.locator("details").filter({ hasText: /resume by exact draft ID/i });
      if (!await details.evaluate((element) => (element as HTMLDetailsElement).open)) {
        await details.locator("summary").click();
      }
      return qdevbotWebview.getByTestId("assistant-resume-form");
    });
    await exercise("driver-stage-form", async () => {
      const form = qdevbotWebview.getByTestId("driver-stage-form");
      if (await form.count() > 0) {
        const submit = form.locator('button[type="submit"]');
        if (await submit.isEnabled()) return form;
        await expect(form).toHaveCount(0);
      }
      const opener = qdevbotWebview.getByTestId("stage-open");
      await expect(opener).toBeVisible();
      await opener.click();
      return form;
    });
    const reviewOpeners = qdevbotWebview.locator('[data-testid^="attachment-review-open-"]');
    for (let index = 0; index < await reviewOpeners.count(); index += 1) {
      await reviewOpeners.nth(index).click();
      const review = qdevbotWebview.getByTestId("review-confirm");
      await expect(review).toBeVisible();
      await review.click();
      await expect(qdevbotWebview.getByTestId("review-confirmed-note")).toBeVisible();
    }
    await expect(qdevbotWebview.getByTestId("assistant-continue")).toBeEnabled();
    await qdevbotWebview.getByTestId("assistant-continue").click();
    await exercise("model-add-form");
    await qdevbotWebview.getByTestId("assistant-exit").click();
    await qdevbotWebview.getByTestId("open-settings").click();
    await exercise("save-provider-form", async () => qdevbotWebview.getByTestId("save-provider-form"), async () => {
      const persisted = JSON.parse(readFileSync(modelConfigPath, "utf8")) as typeof modelConfig;
      expect(persisted.defaultModel).toBe(values.provider.defaultModel);
      expect(persisted.thinkingLevel).toBe(values.provider.effort);
      expect(persisted.providers[providerName]).toMatchObject({ baseUrl: values.provider.baseUrl, apiKey: values.provider.apiKey });
      await expect(qdevbotWebview.getByTestId("settings-current")).toContainText(values.provider.defaultModel);
      await expect(qdevbotWebview.getByTestId("settings-current")).toContainText(values.provider.effort);
    });
    await qdevbotWebview.getByTestId("settings-back").click();
    const tutorial = await ensureTutorialResult(qdevbotWebview);
    values.measurementId = tutorial.measurementId;
    values.outputRelativePath = (await qdevbotWebview.getByTestId("tutorial-detail-output-relative").innerText()).trim();
    await qdevbotWebview.getByTestId("topbar-settings").click();
    await exercise("diagnostics-export-form", async () => qdevbotWebview.getByTestId("diagnostics-export-form"), async (activation) => {
      expect(readFileSync(values.diagnosticsPaths[activation]).length).toBeGreaterThan(0);
    });
    await qdevbotWebview.getByTestId("settings-back").click();
    await qdevbotWebview.getByTestId("tab-audit").click();
    await exercise("record-output-form", async () => qdevbotWebview.getByTestId("record-output-form"));
    await exercise("experiment-create", async () => {
      await qdevbotWebview.getByTestId("exp-new").click();
      return qdevbotWebview.getByTestId("experiment-create");
    });
    await qdevbotWebview.getByTestId("tutorial-open-dashboard").click();
    await exercise("dashboard-template-form");
    await exercise("dashboard-add-form", async () => {
      await qdevbotWebview.getByTestId("dashboard-add-toggle").click();
      return qdevbotWebview.getByTestId("dashboard-add-form");
    });

    const sourceExperimentName = (await qdevbotWebview.getByTestId("experiment-current").locator("b").innerText()).trim();
    const sourceCardCount = await qdevbotWebview.getByTestId("dashboard-grid").locator(":scope > *").count();
    expect(sourceCardCount).toBeGreaterThan(0);
    await qdevbotWebview.getByTestId("dashboard-save").click();
    await expect(qdevbotWebview.getByTestId("dashboard-save")).toBeDisabled();
    const reusableTemplateName = `CSP reusable ${Date.now().toString(36)}`;
    await qdevbotWebview.getByTestId("dashboard-template-name").fill(reusableTemplateName);
    await qdevbotWebview.getByTestId("dashboard-save-template").click();
    await expect(qdevbotWebview.getByTestId("dashboard-template-select").locator("option").filter({ hasText: reusableTemplateName })).toHaveCount(1);

    const crumb = (await qdevbotWebview.getByTestId("topbar-crumb").innerText()).trim();
    const separator = crumb.lastIndexOf(" — ");
    if (separator < 0) throw new Error(`CSP Project crumb does not expose its canonical path: ${crumb}`);
    const projectPath = crumb.slice(separator + 3);
    writeFileSync(join(projectPath, "csp-tab-a.md"), "# CSP tab A\n", { mode: 0o600 });
    writeFileSync(join(projectPath, "csp-tab-b.md"), "# CSP tab B\n", { mode: 0o600 });
    await qdevbotWebview.getByTestId("tab-files").click();
    await qdevbotWebview.getByTestId("file-csp-tab-a.md").click();
    await qdevbotWebview.getByTestId("file-csp-tab-b.md").click();
    await expect(qdevbotWebview.getByTestId("file-tab-csp-tab-a.md")).toHaveAttribute("aria-selected", "false");
    await expect(qdevbotWebview.getByTestId("file-tab-csp-tab-b.md")).toHaveAttribute("aria-selected", "true");
    await qdevbotWebview.getByTestId("file-tab-csp-tab-a.md").click();
    await expect(qdevbotWebview.getByTestId("file-preview-content")).toContainText("CSP tab A");
    await qdevbotWebview.getByTestId("file-tab-close-csp-tab-a.md").click();
    await expect(qdevbotWebview.getByTestId("file-tab-csp-tab-a.md")).toHaveCount(0);
    await qdevbotWebview.getByTestId("tab-notebook").click();
    await qdevbotWebview.getByTestId("dashboard-window-close").click();
    await expect(qdevbotWebview.getByTestId("dashboard-window")).toHaveCount(0);

    const targetExperimentName = `CSP template target ${Date.now().toString(36)}`;
    await qdevbotWebview.getByTestId("exp-new").click();
    await qdevbotWebview.getByTestId("exp-create-name").fill(targetExperimentName);
    await qdevbotWebview.getByTestId("exp-create-submit").click();
    await expect(qdevbotWebview.getByTestId("experiment-current")).toContainText(targetExperimentName);
    await qdevbotWebview.getByTestId("toggle-dashboard-window").click();
    await expect(qdevbotWebview.getByTestId("dashboard-empty")).toBeVisible();
    await qdevbotWebview.getByTestId("dashboard-template-select").selectOption({ label: `${reusableTemplateName} · ${sourceCardCount} cards` });
    await qdevbotWebview.getByTestId("dashboard-apply-template").click();
    await expect(qdevbotWebview.getByTestId("dashboard-grid").locator(":scope > *")).toHaveCount(sourceCardCount);
    await expect(qdevbotWebview.getByTestId("dashboard-window")).toContainText(`template: ${reusableTemplateName}`);

    await qdevbotWebview.locator('[data-testid^="experiment-"]').filter({ hasText: sourceExperimentName }).first().click();
    await expect(qdevbotWebview.getByTestId("experiment-current")).toContainText(sourceExperimentName);
    await expect(qdevbotWebview.getByTestId("dashboard-grid").locator(":scope > *")).toHaveCount(sourceCardCount);

    expect([...observed].sort()).toEqual([...EXPECTED_FORMS].sort());
    expect(await qdevbotWebview.evaluate(() => (globalThis as typeof globalThis & { __qdevbotCspViolations?: unknown[] }).__qdevbotCspViolations ?? [])).toEqual([]);
  });

  test("WB-HAR-PKG-01 maps the real CLI harness into the packaged Desktop state panel", async ({ qdevbotWebview }) => {
    await ensureTutorialResult(qdevbotWebview);
    const harness = qdevbotWebview.getByTestId("harness-panel");
    await expect(harness).toBeVisible();
    if (!await harness.evaluate((element) => (element as HTMLDetailsElement).open)) {
      await harness.locator("summary").click();
    }

    await sendHarnessCommand(qdevbotWebview, "/goal Packaged harness accounting proof --turn-budget 1");
    await expect(qdevbotWebview.getByTestId("harness-goal")).toContainText("Packaged harness accounting proof", { timeout: 120_000 });
    await expect(qdevbotWebview.getByTestId("harness-goal")).toContainText("1/1 turns");
    await sendHarnessCommand(qdevbotWebview, "/goal cancel");
    await expect(qdevbotWebview.getByTestId("harness-goal")).toContainText("none");

    await sendHarnessCommand(qdevbotWebview, "/goal queue add Calibrate exact gate authority");
    await sendHarnessCommand(qdevbotWebview, "/goal queue add Fit the verified trace");
    await expect(qdevbotWebview.getByTestId("harness-queue")).toContainText("1. Calibrate exact gate authority");
    await expect(qdevbotWebview.getByTestId("harness-queue")).toContainText("2. Fit the verified trace");

    await sendHarnessCommand(
      qdevbotWebview,
      "QDEVBOT_PACKAGED_PLAN_REQUEST delegate to the planner and create the durable packaged harness plan.",
    );
    await expect(qdevbotWebview.getByTestId("agent-stream")).toContainText(
      "The planner returned a durable Session-scoped plan artifact.",
      { timeout: 180_000 },
    );
    await sendHarnessCommand(qdevbotWebview, "/model thinking xhigh");
    await expect(qdevbotWebview.getByTestId("harness-model")).toContainText("openai/qdevbot-deterministic · thinking high");
    await expect(qdevbotWebview.getByTestId("agent-stream")).toContainText("xhigh is unavailable for the current model");
    await expect(qdevbotWebview.getByTestId("harness-plan")).toContainText("packaged-harness · v1");
    await expect(qdevbotWebview.getByTestId("harness-plan")).toContainText("[completed] Bind the exact Session");
    await expect(qdevbotWebview.getByTestId("harness-plan")).toContainText("[in_progress] Verify Desktop projection");
    await expect(qdevbotWebview.getByTestId("harness-todos")).toContainText("Run the consented simulated gate scan");

    await sendHarnessCommand(qdevbotWebview, "/model thinking medium");
    await sendHarnessCommand(qdevbotWebview, "/goal queue clear");
    await expect(qdevbotWebview.getByTestId("harness-queue")).toContainText("empty");
  });

  test("WB-HIST-PKG-01 runs and stops a real historical analysis kernel without disturbing control", async ({ qdevbotWebview }) => {
    await ensureActiveTutorialControl(qdevbotWebview);
    const selectedName = (await qdevbotWebview.getByTestId("experiment-current").locator("b").innerText()).trim();
    await qdevbotWebview.getByTestId("exp-start-analysis").click();
    const warning = qdevbotWebview.getByTestId("analysis-confirm");
    await expect(warning).toContainText(/no Station, no QCoDeS instruments, and no InstrMCP/i);
    await qdevbotWebview.getByTestId("analysis-confirm-yes").click();
    await expect(qdevbotWebview.getByTestId("session-analysis-kernel")).toBeVisible({ timeout: 180_000 });
    await expect(qdevbotWebview.getByTestId("experiment-current")).toContainText(selectedName);
    await expect(qdevbotWebview.getByTestId("safety-strip")).toBeVisible();

    await qdevbotWebview.getByTestId("composer-input").fill("/exit");
    await qdevbotWebview.getByTestId("send-button").click();
    await expect(qdevbotWebview.getByTestId("exit-request-banner")).toBeVisible();
    await qdevbotWebview.getByTestId("exit-confirm").click();
    await expect(qdevbotWebview.getByTestId("session-analysis-kernel")).toHaveCount(0, { timeout: 120_000 });
    await expect(qdevbotWebview.getByTestId("safety-strip")).toBeVisible();
    await expect(qdevbotWebview.getByTestId("toast-info").last()).toContainText(/Analysis Session stopped/i);
  });

  test("WB-CSP-PKG-05 keeps form navigation blocked while real Jupyter and Terminal execute", async ({ appWindow, qdevbotWebview }) => {
    const { jupyter } = await ensureTutorialResult(qdevbotWebview);
    const sandbox = (await (await qdevbotWebview.frameElement()).getAttribute("sandbox"))?.split(/\s+/) ?? [];
    expect(sandbox).toContain("allow-forms");
    await expect(jupyter.locator(".jp-Notebook, [data-jp-kernel-user]:visible").first()).toBeVisible();
    await qdevbotWebview.getByTestId("tutorial-open-notebook").click();
    const notebookOutputs = jupyter.locator(".jp-NotebookPanel .jp-OutputArea-output");
    await expect(notebookOutputs.last()).not.toBeEmpty();
    await expect(jupyter.locator(
      ".jp-NotebookPanel .jp-OutputArea-output[data-mime-type='application/vnd.jupyter.stderr'], .jp-NotebookPanel .jp-OutputArea-error",
    )).toHaveCount(0);
    const crumb = (await qdevbotWebview.getByTestId("topbar-crumb").innerText()).trim();
    const separator = crumb.lastIndexOf(" — ");
    if (separator < 0) throw new Error(`CSP terminal journey cannot resolve its active Project: ${crumb}`);
    const terminalProof = join(crumb.slice(separator + 3), ".qdevbot", "csp-terminal-proof.txt");
    await appWindow.locator("[data-qdevbot-advanced-terminal]").click();
    const terminal = appWindow.locator(".terminal-outer-container .xterm textarea");
    await expect(appWindow.locator(".terminal-outer-container .xterm-screen canvas").first()).toBeVisible();
    const terminalCommand = process.platform === "win32"
      ? `[IO.File]::WriteAllText('${terminalProof.replace(/'/g, "''")}', 'QDB_CSP_TERMINAL_OK')`
      : `/usr/bin/printf QDB_CSP_TERMINAL_OK > ${JSON.stringify(terminalProof)}`;
    await terminal.pressSequentially(terminalCommand);
    await terminal.press("Enter");
    await expect.poll(() => {
      try { return readFileSync(terminalProof, "utf8"); } catch { return null; }
    }, { message: "real Code OSS terminal command must commit its Project-local proof" }).toBe("QDB_CSP_TERMINAL_OK");
    expect(sandbox).toContain("allow-forms");
  });
});
