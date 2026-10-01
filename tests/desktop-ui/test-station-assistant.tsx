// @vitest-environment jsdom
/**
 * AST tests (UI-only mock): the Station Driver Assistant wizard — draft CAS,
 * multi-driver stage/detach, attachment-owned review (digest shown), structured
 * model → preview (token, verbatim readiness + execution evidence), immutable
 * commit, promotion into the Station Library, and restart revision discovery.
 * Real-adapter proof lives in test-adapter-integration.ts (AST-INT).
 */

import { createHash } from "node:crypto";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import {
  declarativeSafeValueIssue,
  parseDeclarativeSafeValue,
} from "../../desktop/webview/src/features/station/StationPreviewPanel";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore, type PrefsStore } from "../../desktop/webview/src/state/persistence";
import { sha256HexUtf8 } from "../../desktop/webview/src/state/sha256";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { fixtureDriverSourceDmm, fixtureDriverSourceLockin } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import type { DesktopRequest, DesktopResponse } from "../../src/desktop/contract";

afterEach(() => cleanup());

it("preserves numeric-looking QCoDeS Enum safety values as text", () => {
  expect(parseDeclarativeSafeValue("0", "Enum")).toBe("0");
  expect(parseDeclarativeSafeValue("0", "Numbers")).toBe(0);
  expect(parseDeclarativeSafeValue('"tr_shg"', "Enum", ["tr_rkerr", "tr_shg"])).toBe("tr_shg");
  expect(declarativeSafeValueIssue('"0"', { kind: "Enum", allowedValues: ["tr_rkerr", "tr_shg"] }))
    .toContain("tr_rkerr");
});

async function renderStations(options?: { transport?: MockTransport; prefs?: PrefsStore }) {
  const transport = options?.transport ?? new MockTransport({ latency: 0 });
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: options?.prefs ?? createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  await screen.findByTestId("agent-pane");
  fireEvent.click(screen.getByTestId("nav-home"));
  await screen.findByTestId("recent-projects");
  fireEvent.click(screen.getByTestId("action-stations"));
  const panel = await screen.findByTestId("welcome-stations");
  return { store, transport, client, panel };
}

async function openAssistant(panel: HTMLElement) {
  fireEvent.click(within(panel).getByTestId("station-peer-assistant"));
  return within(panel).findByTestId("station-assistant");
}

async function createDraft(assistant: HTMLElement, name = "Lab Station") {
  fireEvent.change(within(assistant).getByTestId("assistant-name"), { target: { value: name } });
  fireEvent.click(within(assistant).getByTestId("assistant-create-draft"));
  await within(assistant).findByTestId("assistant-draft-identity");
}

async function stageDriver(
  assistant: HTMLElement,
  options: { module?: string; className?: string; source?: string } = {},
) {
  fireEvent.click(within(assistant).getByTestId("stage-open"));
  const form = await within(assistant).findByTestId("driver-stage-form");
  fireEvent.change(within(form).getByTestId("stage-module"), { target: { value: options.module ?? "mock_dmm" } });
  fireEvent.change(within(form).getByTestId("stage-class"), { target: { value: options.className ?? "MockDmm" } });
  fireEvent.change(within(form).getByTestId("stage-manufacturer"), { target: { value: "Example Instruments" } });
  fireEvent.change(within(form).getByTestId("stage-model"), { target: { value: "DMM-1" } });
  fireEvent.change(within(form).getByTestId("stage-source"), { target: { value: options.source ?? fixtureDriverSourceDmm() } });
  fireEvent.click(within(form).getByTestId("stage-submit"));
  await within(assistant).findByTestId("attachment-list");
}

async function confirmFirstReview(store: DesktopStore, assistant: HTMLElement) {
  const attachmentId = store.getState().assistant.wizard.attachments[0]!.attachment.attachmentId;
  fireEvent.click(within(assistant).getByTestId(`attachment-review-open-${attachmentId}`));
  await within(assistant).findByTestId("review-digest");
  fireEvent.click(within(assistant).getByTestId("review-confirm"));
  await within(assistant).findByText("confirmed", { selector: `[data-testid="attachment-review-${attachmentId}"]` });
}

async function addInstrument(assistant: HTMLElement) {
  fireEvent.change(within(assistant).getByTestId("model-inst-name"), { target: { value: "dmm" } });
  fireEvent.change(within(assistant).getByTestId("model-inst-address"), { target: { value: "USB0::1::INSTR" } });
  fireEvent.click(within(assistant).getByTestId("model-inst-add"));
  await within(assistant).findByTestId("model-inst-dmm");
}

async function addInitAndParameter(assistant: HTMLElement) {
  fireEvent.change(within(assistant).getByTestId("model-init-name-dmm"), { target: { value: "timeout" } });
  fireEvent.change(within(assistant).getByTestId("model-init-kind-dmm"), { target: { value: "number" } });
  fireEvent.change(within(assistant).getByTestId("model-init-value-dmm"), { target: { value: "2" } });
  fireEvent.click(within(assistant).getByTestId("model-init-add-dmm"));
  await within(assistant).findByTestId("model-init-entry-dmm-timeout");
  fireEvent.change(within(assistant).getByTestId("model-param-path-dmm"), { target: { value: "voltage" } });
  fireEvent.change(within(assistant).getByTestId("model-param-label-dmm"), { target: { value: "Voltage" } });
  fireEvent.change(within(assistant).getByTestId("model-param-unit-dmm"), { target: { value: "V" } });
  fireEvent.click(within(assistant).getByTestId("model-param-add-dmm"));
  await within(assistant).findByTestId("model-param-entry-dmm-voltage");
}

async function continueTo(assistant: HTMLElement) {
  fireEvent.click(within(assistant).getByTestId("assistant-continue"));
}

/** Full happy path up to a generated preview. */
async function driveToPreview(store: DesktopStore, panel: HTMLElement) {
  const assistant = await openAssistant(panel);
  await createDraft(assistant);
  await stageDriver(assistant);
  await confirmFirstReview(store, assistant);
  await continueTo(assistant); // drivers → model
  await within(assistant).findByTestId("model-editor");
  await addInstrument(assistant);
  await addInitAndParameter(assistant);
  await continueTo(assistant); // model → capability
  await within(assistant).findByTestId("capability-panel");
  // Capability gate: every model instrument needs an explicit review before preview.
  expect(await store.wizardInspectCapability("dmm")).toBe(true);
  expect(await store.wizardConfirmCapabilityReview("dmm")).toBe(true);
  await continueTo(assistant); // capability → preview
  await within(assistant).findByTestId("preview-panel");
  fireEvent.click(within(assistant).getByTestId("preview-generate"));
  await within(assistant).findByTestId("preview-result");
  return assistant;
}

/** Full happy path up to a committed immutable revision. */
async function driveToCommit(store: DesktopStore, panel: HTMLElement) {
  const assistant = await driveToPreview(store, panel);
  fireEvent.click(within(assistant).getByTestId("preview-commit"));
  await within(assistant).findByTestId("preview-commit-confirm");
  fireEvent.click(within(assistant).getByTestId("preview-commit-yes"));
  await within(assistant).findByTestId("revision-receipt");
  return assistant;
}

describe("AST: Station Driver Assistant wizard (component, UI-only mock)", () => {
  it("AST-1 creates a draft and shows its identity; audit records draft.created", async () => {
    const { store, panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);

    const identity = within(assistant).getByTestId("assistant-draft-identity");
    const draft = store.getState().assistant.wizard.draft!;
    expect(identity.textContent).toContain("Lab Station");
    expect(identity.textContent).toContain(draft.draftId);
    expect(identity.textContent).toContain("revision 1");
    expect(store.getState().assistant.wizard.audit.map((entry) => entry.action)).toContain("draft.created");
  });

  it("AST-1B starts another draft without deleting the current one", async () => {
    const { store, panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant, "First Station");
    const firstDraftId = store.getState().assistant.wizard.draft!.draftId;

    fireEvent.click(within(assistant).getByTestId("assistant-step-draft"));
    fireEvent.click(within(assistant).getByTestId("assistant-reset"));

    await waitFor(() => expect(store.getState().assistant.wizard.draft).toBeNull());
    expect(within(assistant).queryByTestId("assistant-draft-identity")).toBeNull();
    expect(within(assistant).getByTestId("assistant-create-draft").textContent).toBe("Start setup");
    await within(assistant).findByTestId(`assistant-draft-${firstDraftId}`);

    await createDraft(assistant, "Second Station");
    expect(store.getState().assistant.wizard.draft!.draftId).not.toBe(firstDraftId);
  });

  it("AST-2 stages the first driver: listed as review-missing with the static-scan summary", async () => {
    const { store, panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    await stageDriver(assistant);

    const entry = store.getState().assistant.wizard.attachments[0]!;
    const id = entry.attachment.attachmentId;
    expect(within(assistant).getByTestId(`attachment-module-${id}`).textContent).toBe("mock_dmm.MockDmm");
    expect(within(assistant).getByTestId(`attachment-review-${id}`).textContent).toBe("missing");
    const scan = within(assistant).getByTestId(`attachment-scan-${id}`).textContent!;
    expect(scan).toContain("constructor(name, address, timeout)");
    expect(scan).toContain("parameters: current, voltage");
    expect(scan).toContain("never imported or instantiated");
  });

  it("AST-3 stages a second driver, lists both, and detaches one", async () => {
    const { store, panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    await stageDriver(assistant);
    await stageDriver(assistant, { module: "mock_lockin", className: "MockLockin", source: fixtureDriverSourceLockin() });

    let attachments = store.getState().assistant.wizard.attachments;
    expect(attachments).toHaveLength(2);
    const modules = attachments.map((entry) => `${entry.driver.moduleName}.${entry.driver.className}`);
    expect(modules).toEqual(["mock_dmm.MockDmm", "mock_lockin.MockLockin"]);

    const first = attachments[0]!.attachment;
    fireEvent.click(within(assistant).getByTestId(`attachment-detach-${first.attachmentId}`));
    fireEvent.click(await within(assistant).findByTestId(`attachment-detach-confirm-${first.attachmentId}`));

    await within(assistant).findByText("mock_lockin.MockLockin");
    attachments = store.getState().assistant.wizard.attachments;
    expect(attachments).toHaveLength(1);
    expect(attachments[0]!.driver.className).toBe("MockLockin");
    expect(store.getState().assistant.wizard.audit.map((entry) => entry.action)).toContain("driver.detached");
  });

  it("AST-4 review shows the source and the attested digest, then confirms", async () => {
    const { store, panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    await stageDriver(assistant);

    const entry = store.getState().assistant.wizard.attachments[0]!;
    const id = entry.attachment.attachmentId;
    fireEvent.click(within(assistant).getByTestId(`attachment-review-open-${id}`));
    const review = await within(assistant).findByTestId(`review-${id}`);
    expect(within(review).getByTestId("review-source").textContent).toContain("class MockDmm");
    // No blind confirm: the exact attested hashes are displayed.
    expect(within(review).getByTestId("review-source-sha").textContent).toBe(entry.driver.sourceSha256);
    expect(within(review).getByTestId("review-digest").textContent).toBe(entry.driver.reviewedDigest);
    expect(within(review).getByTestId("review-scan").textContent).toContain("entry point");

    fireEvent.click(within(review).getByTestId("review-confirm"));
    await within(assistant).findByText("confirmed", { selector: `[data-testid="attachment-review-${id}"]` });
    expect(store.getState().assistant.wizard.attachments[0]!.attachment.reviewStatus).toBe("confirmed");
    expect(store.getState().assistant.wizard.audit.map((entry) => entry.action)).toContain("driver.review.confirmed");
  });

  it("AST-5 preview is gated on a reviewed driver, renders verbatim honesty, and is invalidated by model edits", async () => {
    const { store, panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    await stageDriver(assistant);

    // Not reviewed yet: the model step cannot bind any driver.
    await continueTo(assistant);
    await within(assistant).findByTestId("model-no-drivers");
    expect(within(assistant).queryByTestId("model-add-form")).toBeNull();

    fireEvent.click(within(assistant).getByTestId("assistant-back"));
    await confirmFirstReview(store, assistant);
    await continueTo(assistant);
    await addInstrument(assistant);
    await addInitAndParameter(assistant);
    await continueTo(assistant); // model → capability
    await within(assistant).findByTestId("capability-panel");
    expect(await store.wizardInspectCapability("dmm")).toBe(true);
    expect(await store.wizardConfirmCapabilityReview("dmm")).toBe(true);
    await continueTo(assistant); // capability → preview
    fireEvent.click(await within(assistant).findByTestId("preview-generate"));
    const preview = await within(assistant).findByTestId("preview-result");

    expect(within(preview).getByTestId("preview-yaml").textContent).toContain("type: mock_dmm.MockDmm");
    expect(within(preview).getByTestId("preview-yaml").textContent).toContain("voltage");
    expect(within(preview).getByTestId("readiness-importable").textContent).toBe("importable");
    expect(within(preview).getByTestId("readiness-driver-verification").textContent).toContain("reviewed-runtime-observation");
    expect(within(preview).getByTestId("readiness-runtime").textContent).toBe("Not runtime-verified");
    expect(within(preview).getByTestId("readiness-control").textContent).toBe("Not control-ready");
    expect(within(preview).getByTestId("readiness-control-readiness").textContent).toBe("missing-safety");
    // Every execution-evidence flag renders as an honest "no …" badge.
    for (const key of [
      "userDriverCodeExecuted",
      "candidateSourceExecuted",
      "driverImported",
      "instrumentInstantiated",
      "deviceCommandSent",
      "networkScanPerformed",
      "connectivityChecked",
    ]) {
      expect(within(preview).getByTestId(`evidence-${key}`).textContent).toMatch(/^no /);
    }
    expect(within(preview).getByTestId("preview-issues").textContent).toContain("CONTROL_DESCRIPTOR_MISSING");
    expect(within(preview).getByTestId("preview-token-note").textContent).toContain("expires at");

    // Editing the model after a preview invalidates the token: preview cleared, re-prompted.
    fireEvent.click(within(assistant).getByTestId("assistant-back")); // preview → capability
    fireEvent.click(within(assistant).getByTestId("assistant-back")); // capability → model
    fireEvent.change(await within(assistant).findByTestId("model-init-name-dmm"), { target: { value: "retries" } });
    fireEvent.change(within(assistant).getByTestId("model-init-value-dmm"), { target: { value: "3" } });
    fireEvent.click(within(assistant).getByTestId("model-init-add-dmm"));
    expect(store.getState().assistant.wizard.preview).toBeNull();
    await screen.findByTestId("toast-info");
    await continueTo(assistant);
    // The model change also retired the capability reviews — re-review is required.
    await within(assistant).findByTestId("capability-panel");
    expect(within(assistant).queryByTestId("preview-result")).toBeNull();
    expect(within(assistant).getByTestId("capability-progress").textContent).toContain("0 of 1 instruments reviewed");
    expect(await store.wizardInspectCapability("dmm")).toBe(true);
    expect(await store.wizardConfirmCapabilityReview("dmm")).toBe(true);
    await continueTo(assistant);
    await within(assistant).findByTestId("preview-generate");
  });

  it("serializes candidate saves and keeps newer model edits when an older committed response arrives late", async () => {
    const transport = new MockTransport({ latency: 0 });
    const { store, client, panel } = await renderStations({ transport });
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    await stageDriver(assistant);
    await confirmFirstReview(store, assistant);
    await continueTo(assistant);
    await within(assistant).findByTestId("model-editor");
    await addInstrument(assistant);
    await addInitAndParameter(assistant);

    const originalRequest = transport.request.bind(transport);
    let candidateSaveCalls = 0;
    let releaseFirstResponse: (() => void) | null = null;
    let markBackendCommitted: (() => void) | null = null;
    const backendCommitted = new Promise<void>((resolve) => { markBackendCommitted = resolve; });
    vi.spyOn(transport, "request").mockImplementation(async (request) => {
      if (request.method !== "station.assistant.candidate.save" || candidateSaveCalls > 0) {
        return originalRequest(request);
      }
      candidateSaveCalls += 1;
      const committedResponse = await originalRequest(request);
      markBackendCommitted?.();
      await new Promise<void>((resolve) => { releaseFirstResponse = resolve; });
      return committedResponse;
    });

    fireEvent.click(within(assistant).getByTestId("assistant-continue"));
    await backendCommitted;
    expect(store.getState().assistant.wizard.candidateSaving).toBe(true);
    expect((within(assistant).getByTestId("assistant-continue") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(within(assistant).getByTestId("model-param-path-dmm"), { target: { value: "current" } });
    fireEvent.change(within(assistant).getByTestId("model-param-label-dmm"), { target: { value: "Current" } });
    fireEvent.change(within(assistant).getByTestId("model-param-unit-dmm"), { target: { value: "A" } });
    fireEvent.click(within(assistant).getByTestId("model-param-add-dmm"));
    await within(assistant).findByTestId("model-param-entry-dmm-current");
    expect(store.getState().assistant.wizard.candidateSaving).toBe(true);
    expect(await store.wizardSaveCandidate()).toBe(false);
    expect(candidateSaveCalls).toBe(1);

    await act(async () => releaseFirstResponse?.());
    await waitFor(() => expect(store.getState().assistant.wizard.candidateSaving).toBe(false));
    const afterLateResponse = store.getState().assistant.wizard;
    expect(afterLateResponse.step).toBe("model");
    expect(afterLateResponse.model.instruments[0]!.parameters.map((parameter) => parameter.path)).toEqual(["voltage", "current"]);
    expect(afterLateResponse.profileCandidate?.candidateRevision).toBe(1);
    expect(afterLateResponse.profileCandidate?.model.instruments[0]!.parameters.map((parameter) => parameter.path)).toEqual(["voltage"]);
    expect(afterLateResponse.candidateStale).toBe(true);

    fireEvent.click(within(assistant).getByTestId("assistant-continue"));
    await within(assistant).findByTestId("capability-panel");
    const durable = await client.call("station.assistant.candidate.get", {
      draftId: afterLateResponse.draft!.draftId,
    });
    expect(durable.candidate?.candidateRevision).toBe(2);
    expect(durable.candidate?.model.instruments[0]!.parameters.map((parameter) => parameter.path)).toEqual(["voltage", "current"]);
  });

  it("keeps local edits across an external candidate CAS winner and saves them on retry", async () => {
    const transport = new MockTransport({ latency: 0 });
    const { store, client, panel } = await renderStations({ transport });
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    await stageDriver(assistant);
    await confirmFirstReview(store, assistant);
    await continueTo(assistant);
    await within(assistant).findByTestId("model-editor");
    await addInstrument(assistant);
    await addInitAndParameter(assistant);
    expect(await store.wizardSaveCandidate()).toBe(true);

    fireEvent.change(within(assistant).getByTestId("model-param-path-dmm"), { target: { value: "current" } });
    fireEvent.click(within(assistant).getByTestId("model-param-add-dmm"));
    await within(assistant).findByTestId("model-param-entry-dmm-current");
    const localModel = structuredClone(store.getState().assistant.wizard.model);
    const draft = store.getState().assistant.wizard.draft!;
    const firstCandidate = store.getState().assistant.wizard.profileCandidate!;
    const externalModel = structuredClone(firstCandidate.model);
    externalModel.instruments[0]!.address = "USB0::external::INSTR";
    const externalWinner = await client.call("station.assistant.candidate.save", {
      draftId: draft.draftId,
      expectedDraftRevision: draft.revision,
      expectedCandidateRevision: firstCandidate.candidateRevision,
      model: externalModel,
      controlDescriptor: firstCandidate.controlDescriptor,
    });

    expect(await store.wizardSaveCandidate()).toBe(false);
    const recovered = store.getState().assistant.wizard;
    expect(recovered.model).toEqual(localModel);
    expect(recovered.profileCandidate?.candidateRevision).toBe(externalWinner.candidate.candidateRevision);
    expect(recovered.candidateStale).toBe(true);
    expect((await screen.findByTestId("toast-warning")).textContent).toContain("latest edits kept");

    expect(await store.wizardSaveCandidate()).toBe(true);
    const durable = await client.call("station.assistant.candidate.get", { draftId: draft.draftId });
    expect(durable.candidate?.candidateRevision).toBe(3);
    expect(durable.candidate?.model).toEqual(localModel);
  });

  it("AST-6 commit produces the immutable receipt and converts the commit action", async () => {
    const { store, panel } = await renderStations();
    const assistant = await driveToCommit(store, panel);

    const revision = store.getState().assistant.wizard.revision!;
    expect(revision.stationRevisionId).toMatch(/^[a-f0-9]{64}$/);
    expect(within(assistant).getByTestId("revision-id").textContent).toBe(revision.stationRevisionId);
    expect(within(assistant).getByTestId("revision-yaml-sha").textContent).toBe(revision.stationYamlSha256);
    expect(within(assistant).getByTestId("revision-readiness").textContent).toBe("missing-safety");
    expect(within(assistant).getByTestId("revision-discovery-note").textContent).toContain("immutable");
    // The commit action is gone after success; only the receipt + promote remain.
    expect(within(assistant).queryByTestId("preview-commit")).toBeNull();
    await within(assistant).findByTestId("revision-promote");
  });

  it("AST-7 CAS conflict reloads the draft and toasts instead of overwriting", async () => {
    const { store, client, panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    await stageDriver(assistant);

    // External actor renames the draft, bumping its revision.
    const draft = store.getState().assistant.wizard.draft!;
    await client.call("station.assistant.draft.save", {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      name: "Renamed outside",
    });

    // The next mutation refuses on CAS; the store reloads and reports it.
    await stageDriver(assistant, { module: "mock_lockin", className: "MockLockin", source: fixtureDriverSourceLockin() });
    const toast = await screen.findByTestId("toast-warning");
    expect(toast.textContent).toContain("Draft changed — reloaded latest");
    const refreshed = store.getState().assistant.wizard.draft!;
    expect(refreshed.name).toBe("Renamed outside");
    expect(refreshed.revision).toBe(draft.revision + 1);
    // The refused driver was NOT staged.
    expect(store.getState().assistant.wizard.attachments).toHaveLength(1);
  });

  it("AST-8 rediscovers and resumes a durable draft after a fresh boot with empty prefs", async () => {
    const transport = new MockTransport({ latency: 0 });
    const prefs = createMemoryPrefsStore();
    const first = await renderStations({ transport, prefs });
    const assistant = await openAssistant(first.panel);
    await createDraft(assistant, "Resume Station");
    const draftId = first.store.getState().assistant.wizard.draft!.draftId;

    // Fresh boot: new store + EMPTY prefs, same adapter. Durable discovery,
    // not assistantLastDraftId, must find the draft.
    cleanup();
    const requestSpy = vi.spyOn(transport, "request");
    const second = await renderStations({ transport, prefs: createMemoryPrefsStore() });
    const reopened = await openAssistant(second.panel);
    const discovered = await within(reopened).findByTestId(`assistant-draft-${draftId}`);
    expect(discovered.textContent).toContain("Resume Station");
    fireEvent.click(discovered);

    const identity = await within(reopened).findByTestId("assistant-draft-identity");
    expect(identity.textContent).toContain("Resume Station");
    expect(second.store.getState().assistant.wizard.draft!.draftId).toBe(draftId);
    const listCalls = requestSpy.mock.calls.filter(([request]) => request.method === "station.assistant.draft.list");
    expect(listCalls.length).toBeGreaterThan(0);
    expect(listCalls.at(-1)![0].payload).toEqual({});
  });

  it("AST-9 renders per-field preview issues for an invalid descriptor reference", async () => {
    const { store, panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    await stageDriver(assistant);
    await confirmFirstReview(store, assistant);
    await continueTo(assistant);
    await addInstrument(assistant);
    await addInitAndParameter(assistant);
    await continueTo(assistant); // model → capability
    await within(assistant).findByTestId("capability-panel");
    expect(await store.wizardInspectCapability("dmm")).toBe(true);
    expect(await store.wizardConfirmCapabilityReview("dmm")).toBe(true);
    await continueTo(assistant); // capability → preview
    await within(assistant).findByTestId("preview-panel");

    const descriptor = {
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [{ instrument: "dmm", parameter: "nonexistent" }], identityQueries: [] },
      safetyProvider: {
        providerId: "example-provider",
        providerRevision: "rev-1",
        abortSummary: "abort",
        finalizationSummary: "finalize",
        finalReadbacks: [],
        preserveStateSupported: false,
      },
    };
    fireEvent.change(within(assistant).getByTestId("preview-descriptor"), { target: { value: JSON.stringify(descriptor) } });
    fireEvent.click(within(assistant).getByTestId("preview-generate"));

    const preview = await within(assistant).findByTestId("preview-result");
    const issues = within(preview).getByTestId("preview-issues");
    expect(issues.textContent).toContain("[error] CONTROL_UNKNOWN_PARAMETER $.controlDescriptor.health.readbacks[0].parameter");
    expect(issues.textContent).toContain("not present in the reviewed driver capability");
    expect(within(preview).getByTestId("readiness-importable").textContent).toBe("not importable");
    expect(within(preview).getByTestId("readiness-control-readiness").textContent).toBe("invalid");
    // No token, nothing to commit.
    expect(within(preview).getByTestId("preview-no-token")).toBeTruthy();
    expect((within(preview).getByTestId("preview-commit") as HTMLButtonElement).disabled).toBe(true);
  });

  it("AST-9B builds an exact control descriptor from a valid installed provider and invalidates stale preview evidence", async () => {
    const providerRevision = "f".repeat(64);
    const transport = new MockTransport({
      latency: 0,
      safetyProviderPackages: [
        {
          providerId: "lab-safety",
          providerRevision,
          implementationSha256: providerRevision,
          provenance: "station-owned-reviewed-package",
          packageRelativePath: `station-safety/providers/lab-safety/${providerRevision}`,
          valid: true,
          activeResolvable: true,
          issues: [],
        },
        {
          providerId: "damaged-safety",
          providerRevision: "e".repeat(64),
          implementationSha256: "e".repeat(64),
          provenance: "station-owned-reviewed-package",
          packageRelativePath: `station-safety/providers/damaged-safety/${"e".repeat(64)}`,
          valid: false,
          activeResolvable: true,
          issues: ["Manifest drifted."],
        },
      ],
    });
    const { store, panel } = await renderStations({ transport });
    const assistant = await driveToCapability(store, panel);
    fireEvent.click(within(assistant).getByTestId("assistant-back"));
    await within(assistant).findByTestId("model-editor");
    fireEvent.change(within(assistant).getByTestId("model-param-path-dmm"), { target: { value: "current" } });
    fireEvent.change(within(assistant).getByTestId("model-param-label-dmm"), { target: { value: "Current" } });
    fireEvent.change(within(assistant).getByTestId("model-param-unit-dmm"), { target: { value: "A" } });
    fireEvent.click(within(assistant).getByTestId("model-param-add-dmm"));
    await within(assistant).findByTestId("model-param-entry-dmm-current");
    transport.nextCapabilitySetOnlyPaths = ["current"];
    await continueTo(assistant);
    await within(assistant).findByTestId("capability-panel");
    await reviewCapabilityViaUi(assistant);
    await continueTo(assistant);
    const previewPanel = await within(assistant).findByTestId("preview-panel");
    const providerPicker = within(previewPanel).getByTestId("preview-provider-picker");
    const descriptorDetails = within(previewPanel).getByTestId("preview-descriptor-details");
    fireEvent.click(within(descriptorDetails).getByText("Advanced: edit station.control.json"));
    const providerSelect = await within(providerPicker).findByTestId("preview-provider-select") as HTMLSelectElement;
    expect([...providerSelect.options].map((option) => option.textContent).join(" ")).toContain("lab-safety");
    expect([...providerSelect.options].map((option) => option.textContent).join(" ")).not.toContain("damaged-safety");
    const readbackOptions = [
      ...(within(providerPicker).getByTestId("preview-health-readback") as HTMLSelectElement).options,
    ].map((option) => option.textContent).join(" ");
    expect(readbackOptions).toContain("dmm.voltage");
    expect(readbackOptions).not.toContain("dmm.current");

    const reviewedParameter = store.getState().assistant.wizard.model.instruments[0]!.parameters[0]!.path;
    const readbackValue = JSON.stringify(["dmm", reviewedParameter]);
    fireEvent.change(providerSelect, { target: { value: `lab-safety/${providerRevision}` } });
    expect((within(providerPicker).getByTestId("preview-health-readback") as HTMLSelectElement).value).toBe(readbackValue);
    expect((within(providerPicker).getByTestId("preview-final-readback") as HTMLSelectElement).value).toBe(readbackValue);
    expect(within(providerPicker).getByTestId("preview-readback-default-note").textContent).toContain("first reviewed readable parameter");
    fireEvent.click(within(providerPicker).getByTestId("preview-provider-use"));
    const descriptorInput = within(descriptorDetails).getByTestId("preview-descriptor") as HTMLTextAreaElement;
    expect(JSON.parse(descriptorInput.value)).toEqual({
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [{ instrument: "dmm", parameter: reviewedParameter }], identityQueries: [] },
      safetyProvider: {
        providerId: "lab-safety",
        providerRevision,
        abortSummary: "Abort in-flight instrument operations.",
        finalizationSummary: "Finalize the Station and verify final readbacks.",
        finalReadbacks: [{ instrument: "dmm", parameter: reviewedParameter }],
        preserveStateSupported: false,
      },
    });

    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(within(previewPanel).getByTestId("preview-generate"));
    const generated = await within(previewPanel).findByTestId("preview-result");
    expect(within(generated).queryByTestId("preview-issues")).toBeNull();
    expect(within(generated).getByTestId("preview-token-note")).toBeTruthy();
    const candidateCall = [...requestSpy.mock.calls].reverse().find(
      ([request]) => request.method === "station.assistant.candidate.save",
    )?.[0];
    expect((candidateCall?.payload as { controlDescriptor?: unknown }).controlDescriptor).toEqual(JSON.parse(descriptorInput.value));

    fireEvent.change(descriptorInput, { target: { value: `${descriptorInput.value}\n` } });
    expect(within(previewPanel).queryByTestId("preview-result")).toBeNull();
    expect(store.getState().assistant.wizard.preview).toBeNull();

    requestSpy.mockRestore();
    const originalRequest = transport.request.bind(transport);
    let releasePreview: (() => void) | null = null;
    vi.spyOn(transport, "request").mockImplementation((request) => {
      if (request.method !== "station.assistant.profile.preview") return originalRequest(request);
      return new Promise((resolve) => {
        releasePreview = () => void originalRequest(request).then(resolve);
      });
    });
    fireEvent.click(within(previewPanel).getByTestId("preview-generate"));
    await waitFor(() => expect(store.getState().assistant.wizard.previewLoading).toBe(true));
    fireEvent.change(descriptorInput, { target: { value: `${descriptorInput.value}\n` } });
    expect(store.getState().assistant.wizard.previewLoading).toBe(false);
    await act(async () => releasePreview?.());
    await Promise.resolve();
    expect(store.getState().assistant.wizard.preview).toBeNull();
    expect(within(previewPanel).queryByTestId("preview-token-note")).toBeNull();
  });

  it("AST-9C configures built-in safety from reviewed readable and writable parameters", async () => {
    const { store, panel } = await renderStations();
    const assistant = await driveToCapability(store, panel);
    await reviewCapabilityViaUi(assistant);
    await continueTo(assistant);
    const preview = await within(assistant).findByTestId("preview-panel");
    const safety = within(preview).getByTestId("preview-built-in-safety");
    expect(within(safety).getByTestId("preview-safe-value-types").textContent).toContain(
      'Enum values stay text (so 0 stays "0")',
    );
    const health = within(safety).getByTestId("preview-built-in-health") as HTMLSelectElement;
    const enable = within(safety).getByTestId("preview-safety-enable-dmm-voltage") as HTMLInputElement;
    expect(health.value).toBe("");
    fireEvent.change(health, { target: { value: JSON.stringify(["dmm", "voltage"]) } });
    fireEvent.click(enable);
    fireEvent.change(within(safety).getByLabelText("Safe value for dmm.voltage"), { target: { value: "0" } });
    fireEvent.click(within(safety).getByTestId("preview-built-in-use"));

    const descriptor = JSON.parse(store.getState().assistant.wizard.controlDescriptorDraft);
    expect(descriptor).toMatchObject({
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [{ instrument: "dmm", parameter: "voltage" }] },
      safetyProvider: {
        providerId: "qdevbot.declarative-qcodes",
        preserveStateSupported: false,
        finalReadbacks: [{ instrument: "dmm", parameter: "voltage" }],
        safetyPlan: {
          schemaVersion: "qdevbot.declarative-safety-plan/1",
          actions: [{ instrument: "dmm", parameter: "voltage", safeValue: 0 }],
        },
      },
    });
    expect(descriptor.safetyProvider.providerRevision).toMatch(/^[a-f0-9]{64}$/);
  });

  it("AST-9D blocks a safe value outside the reviewed Driver range", async () => {
    const { store, panel } = await renderStations();
    const assistant = await driveToCapability(store, panel);
    await reviewCapabilityViaUi(assistant);
    await continueTo(assistant);
    const safety = within(await within(assistant).findByTestId("preview-panel"))
      .getByTestId("preview-built-in-safety");
    fireEvent.change(within(safety).getByTestId("preview-built-in-health"), {
      target: { value: JSON.stringify(["dmm", "voltage"]) },
    });
    fireEvent.click(within(safety).getByTestId("preview-safety-enable-dmm-voltage"));
    const input = within(safety).getByLabelText("Safe value for dmm.voltage");
    const apply = within(safety).getByTestId("preview-built-in-use") as HTMLButtonElement;

    fireEvent.change(input, { target: { value: "11" } });
    expect(apply.disabled).toBe(true);
    expect(safety.textContent).toContain("Driver range: -10 to 10");

    fireEvent.change(input, { target: { value: "0.55" } });
    expect(apply.disabled).toBe(false);
  });

  it("AST-10 the receipt audit trail renders every event in order", async () => {
    const { store, panel } = await renderStations();
    const assistant = await driveToCommit(store, panel);

    const entries = store.getState().assistant.wizard.audit;
    const actions = entries.map((entry) => entry.action);
    expect(actions).toEqual(["draft.created", "driver.staged", "driver.review.confirmed"]);
    const rendered = within(assistant)
      .getAllByTestId(/^audit-entry-\d+$/)
      .map((node) => node.textContent ?? "");
    expect(rendered[0]).toContain("draft.created");
    expect(rendered[1]).toContain("driver.staged");
    expect(rendered[2]).toContain("driver.review.confirmed");
  });

  it("AST-11 promote saves the revision into the Library with honest not-run probes; re-promote is idempotent", async () => {
    const { store, panel } = await renderStations();
    const assistant = await driveToCommit(store, panel);
    const revision = store.getState().assistant.wizard.revision!;

    fireEvent.click(within(assistant).getByTestId("revision-promote"));
    const evidence = await within(assistant).findByTestId("promotion-evidence");
    expect(within(evidence).getByTestId("promotion-station-id").textContent).toBe(`qdst_${revision.stationRevisionId}`);
    expect(within(evidence).getByTestId("promotion-control-readiness").textContent).toBe("missing-safety");
    expect(within(evidence).getByTestId("promotion-provider-resolved").textContent).toBe("false");
    expect(within(evidence).getByTestId("promotion-no-exec").textContent).toContain("userDriverCodeExecuted: false");
    expect(within(evidence).getByTestId("promotion-driver-mock_dmm").textContent).toContain("probe: not-run");

    // Library list refreshed from the adapter: the promoted Station is visible,
    // with probe badges and NO ready claim.
    const stationId = `qdst_${revision.stationRevisionId}`;
    const row = await within(panel).findByTestId(`station-${stationId}`);
    expect(within(row).getByTestId(`station-readiness-${stationId}`).textContent).not.toBe("ready");
    expect(within(row).getByTestId(`station-driver-${stationId}-mock_dmm`).textContent).toBe("mock_dmm probe:not-run");
    await within(row).findByTestId(`station-promoted-${stationId}`);

    // Double-promote returns the same Library entry; nothing duplicates.
    const before = store.getState().stations.filter((station) => station.stationId === stationId).length;
    expect(before).toBe(1);
    await store.wizardPromoteRevision(revision.stationRevisionId);
    const after = store.getState().stations.filter((station) => station.stationId === stationId).length;
    expect(after).toBe(1);
  });

  it("AST-12 a committed revision is rediscovered via station.revision.list after a restart", async () => {
    const transport = new MockTransport({ latency: 0 });
    const first = await renderStations({ transport });
    await driveToCommit(first.store, first.panel);
    const revisionId = first.store.getState().assistant.wizard.revision!.stationRevisionId;

    // Restart: a brand-new store against the same transport (fresh prefs).
    cleanup();
    const second = await renderStations({ transport, prefs: createMemoryPrefsStore() });
    const reopened = await openAssistant(second.panel);
    const list = await within(reopened).findByTestId("revision-list");
    await within(list).findByTestId(`revision-${revisionId.slice(0, 12)}`);
    expect(second.store.getState().assistant.wizard.revisions.map((revision) => revision.stationRevisionId)).toContain(revisionId);
  });
});

describe("DRAFT-LIST: durable discovery usability", () => {
  it("shows an honest empty state, then a one-shot transport error and reconnects without a local-ID dependency", async () => {
    const transport = new MockTransport({ latency: 0 });
    const { panel } = await renderStations({ transport, prefs: createMemoryPrefsStore() });
    const assistant = await openAssistant(panel);
    await within(assistant).findByTestId("assistant-drafts-empty");

    transport.nextDraftListFailure = "Station draft authority is temporarily unavailable.";
    fireEvent.click(within(assistant).getByTestId("assistant-drafts-refresh"));
    const error = await within(assistant).findByTestId("assistant-drafts-error");
    expect(error.textContent).toContain("temporarily unavailable");
    fireEvent.click(within(error).getByText("Reconnect & retry"));
    await within(assistant).findByTestId("assistant-drafts-empty");
  });
});

describe("LIB: Station Library badges", () => {
  it("LIB-1 station rows render type, readiness, safety, and hash badges verbatim", async () => {
    const { panel } = await renderStations();
    const row = await within(panel).findByTestId("station-station-sim-01");
    expect(within(row).getByTestId("station-type-station-sim-01").textContent).toBe("simulated");
    expect(within(row).getByTestId("station-readiness-station-sim-01").textContent).toBe("ready");
    expect(within(row).getByTestId("station-safety-station-sim-01").textContent).toBe("no safety lock");
    expect(within(row).getByTestId("station-hash-station-sim-01").textContent).toBe("sha256:sim01");

    const real = within(panel).getByTestId("station-station-real-02");
    expect(within(real).getByTestId("station-type-station-real-02").textContent).toBe("local");
    expect(within(real).getByTestId("station-readiness-station-real-02").textContent).toBe("driver-unverified");
  });

  it("LIB-2 the immutable-snapshot note is present", async () => {
    const { panel } = await renderStations();
    const note = await within(panel).findByTestId("station-snapshot-note");
    expect(note.textContent).toContain("freezes an immutable snapshot");
  });
});

describe("WEL-11: three Station peers", () => {
  it("shows Assistant / Import / Simulated as peers; the legacy builder stays collapsed", async () => {
    const { panel } = await renderStations();
    await within(panel).findByTestId("station-peer-assistant");
    await within(panel).findByTestId("station-peer-import");
    await within(panel).findByTestId("station-peer-simulated");

    // Assistant peer opens the wizard.
    expect(within(panel).queryByTestId("station-assistant")).toBeNull();
    fireEvent.click(within(panel).getByTestId("station-peer-assistant"));
    await within(panel).findByTestId("station-assistant");

    // Legacy raw-YAML builder exists but is collapsed by default.
    const advanced = (await within(panel).findByTestId("advanced-builder")) as HTMLDetailsElement;
    expect(advanced.open).toBe(false);
    expect(within(advanced).queryByTestId("station-builder")).toBeNull();
    fireEvent.click(within(advanced).getByText("Advanced: raw Station YAML"));
    await within(advanced).findByTestId("station-builder");
  });
});

/** Deterministic File stand-in: jsdom's File may lack .text() — pin it per instance. */
function makeSourceFile(content: string | Error, name: string): File {
  const file = new File([typeof content === "string" ? content : ""], name, { type: "text/x-python" });
  Object.defineProperty(file, "text", {
    value:
      typeof content === "string"
        ? async () => content
        : async () => {
            throw content;
          },
  });
  return file;
}

const FILE_DRIVER_SOURCE = [
  "from qcodes.instrument import Instrument",
  "",
  "class MockDmm(Instrument):",
  "    def __init__(self, name, address=None):",
  "        super().__init__(name)",
  "        self.address = address",
  "        self.add_parameter('voltage')",
  "",
].join("\n");

describe("FILE: driver source staging via the browser File API", () => {
  it("FILE-0 prepares the bundled managed runtime before staging on a clean Desktop profile", async () => {
    const transport = new MockTransport({ latency: 0 });
    transport.setManagedState("not-installed");
    transport.clearEnvironmentSelection();
    const requestSpy = vi.spyOn(transport, "request");
    const { panel } = await renderStations({ transport });
    const assistant = await openAssistant(panel);
    await createDraft(assistant);

    await stageDriver(assistant);

    expect(within(assistant).getByTestId("attachment-list").textContent).toContain("mock_dmm.MockDmm");
    const methods = requestSpy.mock.calls.map(([request]) => request.method);
    expect(methods.indexOf("runtime.managed.install")).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf("runtime.managed.install")).toBeLessThan(
      methods.indexOf("station.assistant.driver.attachment.stage"),
    );
  });

  it("FILE-1 a successful read fills the textarea with real content, attribution, and module name", async () => {
    const { panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    fireEvent.click(within(assistant).getByTestId("stage-open"));
    await within(assistant).findByTestId("driver-stage-form");

    fireEvent.change(within(assistant).getByTestId("stage-source-file"), {
      target: { files: [makeSourceFile(FILE_DRIVER_SOURCE, "mock_dmm.py")] },
    });

    await waitFor(() => {
      expect((within(assistant).getByTestId("stage-source") as HTMLTextAreaElement).value).toBe(FILE_DRIVER_SOURCE);
    });
    expect(within(assistant).getByTestId("stage-source-attribution").textContent).toBe(
      `Source: file mock_dmm.py (${FILE_DRIVER_SOURCE.length} bytes)`,
    );
    expect((within(assistant).getByTestId("stage-module") as HTMLInputElement).value).toBe("mock_dmm");
    expect(within(assistant).queryByTestId("stage-example")).toBeNull();
  });

  it("FILE-2 a read error renders inline verbatim and never touches the textarea", async () => {
    const { panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    fireEvent.click(within(assistant).getByTestId("stage-open"));
    await within(assistant).findByTestId("driver-stage-form");

    fireEvent.change(within(assistant).getByTestId("stage-source-file"), {
      target: { files: [makeSourceFile(new Error("simulated read failure"), "broken.py")] },
    });

    const error = await within(assistant).findByTestId("stage-source-error");
    expect(error.textContent).toContain("simulated read failure");
    expect((within(assistant).getByTestId("stage-source") as HTMLTextAreaElement).value).toBe("");
  });

  it("FILE-3 empty or whitespace-only content is rejected with an inline error", async () => {
    const { panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    fireEvent.click(within(assistant).getByTestId("stage-open"));
    await within(assistant).findByTestId("driver-stage-form");

    fireEvent.change(within(assistant).getByTestId("stage-source-file"), {
      target: { files: [makeSourceFile("   \n  ", "blank.py")] },
    });

    const error = await within(assistant).findByTestId("stage-source-error");
    expect(error.textContent).toContain("empty or whitespace-only");
    expect((within(assistant).getByTestId("stage-source") as HTMLTextAreaElement).value).toBe("");
  });

  it("FILE-4 a manual edit flips the attribution to pasted/edited", async () => {
    const { panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    fireEvent.click(within(assistant).getByTestId("stage-open"));
    await within(assistant).findByTestId("driver-stage-form");

    fireEvent.change(within(assistant).getByTestId("stage-source-file"), {
      target: { files: [makeSourceFile(FILE_DRIVER_SOURCE, "mock_dmm.py")] },
    });
    await within(assistant).findByTestId("stage-source-attribution");

    fireEvent.change(within(assistant).getByTestId("stage-source"), {
      target: { value: `${FILE_DRIVER_SOURCE}# edited by hand\n` },
    });
    expect(within(assistant).getByTestId("stage-source-attribution").textContent).toBe("Source: pasted or edited");
  });
});

describe("GEN: deterministic Driver Assistant generation", () => {
  it("GEN-1 generates, attributes, stages, and audits a read-only VISA starter", async () => {
    const { store, panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant);
    fireEvent.click(within(assistant).getByTestId("stage-open"));
    const form = await within(assistant).findByTestId("driver-stage-form");
    fireEvent.change(within(form).getByTestId("stage-module"), { target: { value: "generated_dmm" } });
    fireEvent.change(within(form).getByTestId("stage-class"), { target: { value: "GeneratedDmm" } });
    fireEvent.change(within(form).getByTestId("stage-manufacturer"), { target: { value: "Example Instruments" } });
    fireEvent.change(within(form).getByTestId("stage-model"), { target: { value: "DMM-2" } });
    fireEvent.click(within(form).getByTestId("stage-generate-starter"));

    expect((within(form).getByTestId("stage-origin") as HTMLSelectElement).value).toBe("generated");
    expect((within(form).getByTestId("stage-dependencies") as HTMLInputElement).value).toBe("qcodes==0.56.0, pyvisa");
    expect((within(form).getByTestId("stage-source") as HTMLTextAreaElement).value).toContain("get_cmd=\"*IDN?\"");
    expect(within(form).getByTestId("stage-source-attribution").textContent).toContain("locally generated starter");

    fireEvent.click(within(form).getByTestId("stage-submit"));
    await within(assistant).findByTestId("attachment-list");
    const staged = store.getState().assistant.wizard.attachments[0]!;
    expect(staged.driver.sourceOrigin).toBe("generated");
    expect(staged.driver.source).toContain("class GeneratedDmm(VisaInstrument)");
    expect(store.getState().assistant.wizard.audit.map((entry) => entry.action)).toContain("driver.staged");
  });
});

describe("DISC: in-flow resource identity consent", () => {
  class HeldIdentityTransport extends MockTransport {
    private releaseIdentity!: () => void;
    private readonly identityGate = new Promise<void>((resolve) => { this.releaseIdentity = resolve; });
    private markIdentityStarted!: () => void;
    readonly identityStarted = new Promise<void>((resolve) => { this.markIdentityStarted = resolve; });

    override async request(request: DesktopRequest): Promise<DesktopResponse> {
      if (request.method === "station.resource.identityQuery") {
        this.markIdentityStarted();
        await this.identityGate;
      }
      return super.request(request);
    }

    release(): void {
      this.releaseIdentity();
    }
  }

  async function openResourceStage(transport?: MockTransport) {
    const result = await renderStations(transport ? { transport } : undefined);
    const assistant = await openAssistant(result.panel);
    await createDraft(assistant);
    fireEvent.click(within(assistant).getByTestId("stage-open"));
    const form = await within(assistant).findByTestId("driver-stage-form");
    fireEvent.click(within(form).getByTestId("stage-discover"));
    await within(form).findByTestId("stage-discovery-select");
    return { ...result, assistant, form };
  }

  it("DISC-1 keeps *IDN? at zero I/O until a separate selected-resource confirmation, then binds its evidence", async () => {
    const { store, transport, form, assistant } = await openResourceStage();
    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.change(within(form).getByTestId("stage-discovery-select"), { target: { value: "visa-192250643fd49346f07d" } });
    await within(form).findByTestId("stage-resource-review");

    fireEvent.click(within(form).getByTestId("stage-identity-query"));
    const review = await within(form).findByTestId("stage-identity-review");
    expect(review.textContent).toContain("*IDN?");
    expect(review.textContent).toContain("USB0::0x1AB1::0x0615::INSTR");
    expect(requestSpy.mock.calls.filter(([request]) => request.method === "station.resource.identityQuery")).toHaveLength(0);
    fireEvent.click(within(review).getByTestId("stage-identity-cancel"));
    expect(requestSpy.mock.calls.filter(([request]) => request.method === "station.resource.identityQuery")).toHaveLength(0);

    fireEvent.click(within(form).getByTestId("stage-identity-query"));
    fireEvent.click(within(form).getByTestId("stage-identity-confirm"));
    const identity = await within(form).findByTestId("stage-resource-identity");
    expect(identity.textContent).toContain("Simulated Instruments, USB DAQ");
    const identityCalls = requestSpy.mock.calls.filter(([request]) => request.method === "station.resource.identityQuery");
    expect(identityCalls).toHaveLength(1);
    expect(identityCalls[0]![0].payload).toMatchObject({ resourceId: "visa-192250643fd49346f07d", confirmed: true });

    fireEvent.change(within(form).getByTestId("stage-module"), { target: { value: "discovered_dmm" } });
    fireEvent.change(within(form).getByTestId("stage-class"), { target: { value: "DiscoveredDmm" } });
    fireEvent.change(within(form).getByTestId("stage-manufacturer"), { target: { value: "Example Instruments" } });
    fireEvent.change(within(form).getByTestId("stage-model"), { target: { value: "USB DAQ" } });
    fireEvent.change(within(form).getByTestId("stage-source"), {
      target: { value: FILE_DRIVER_SOURCE.replace("MockDmm", "DiscoveredDmm") },
    });
    fireEvent.click(within(form).getByTestId("stage-submit"));
    await within(assistant).findByTestId("attachment-list");

    expect(store.getState().assistant.wizard.attachments[0]!.driver.evidence.resource).toMatchObject({
      kind: "visa",
      resourceId: "visa-192250643fd49346f07d",
      address: "USB0::0x1AB1::0x0615::INSTR",
      sanitizedIdentity: "Simulated Instruments, USB DAQ, SN-001, FW-1.0",
    });
    expect(store.getState().assistant.wizard.attachments[0]!.driver.evidence.resource?.identityOperationId).toMatch(/^op-/);
  });

  it("DISC-2 clears prior identity authority on rediscovery and requires a fresh confirmation", async () => {
    const { store, form } = await openResourceStage();
    fireEvent.change(within(form).getByTestId("stage-discovery-select"), { target: { value: "visa-192250643fd49346f07d" } });
    fireEvent.click(within(form).getByTestId("stage-identity-query"));
    fireEvent.click(within(form).getByTestId("stage-identity-confirm"));
    await within(form).findByTestId("stage-resource-identity");
    const firstDiscoveryId = store.getState().discovery.result!.discoveryId;

    fireEvent.click(within(form).getByTestId("stage-discover"));
    await waitFor(() => expect(store.getState().discovery.result?.discoveryId).not.toBe(firstDiscoveryId));
    expect(store.getState().discovery.identities).toEqual({});
    expect(within(form).queryByTestId("stage-resource-identity")).toBeNull();

    fireEvent.change(within(form).getByTestId("stage-discovery-select"), { target: { value: "visa-192250643fd49346f07d" } });
    await within(form).findByTestId("stage-identity-query");
  });

  it("DISC-3 does not invent a generic identity command for explicit TCP resources", async () => {
    const { form } = await openResourceStage();
    fireEvent.change(within(form).getByTestId("stage-discovery-select"), { target: { value: "tcp-d1ce54c487646edbd04a" } });

    const unsupported = await within(form).findByTestId("stage-identity-unsupported");
    expect(unsupported.textContent).toContain("No generic identity command");
    expect(within(form).queryByTestId("stage-identity-query")).toBeNull();
  });

  it("DISC-4 discards a late identity response when a fresh discovery replaces its authority", async () => {
    const transport = new HeldIdentityTransport({ latency: 0 });
    const { store, form } = await openResourceStage(transport);
    fireEvent.change(within(form).getByTestId("stage-discovery-select"), { target: { value: "visa-192250643fd49346f07d" } });
    fireEvent.click(within(form).getByTestId("stage-identity-query"));
    fireEvent.click(within(form).getByTestId("stage-identity-confirm"));
    await transport.identityStarted;
    await within(form).findByTestId("stage-identity-querying");

    const firstDiscoveryId = store.getState().discovery.result!.discoveryId;
    fireEvent.click(within(form).getByTestId("stage-discover"));
    await waitFor(() => expect(store.getState().discovery.result?.discoveryId).not.toBe(firstDiscoveryId));
    transport.release();

    await waitFor(() => expect(store.getState().discovery.identities).toEqual({}));
    expect(within(form).queryByTestId("stage-resource-identity")).toBeNull();
  });
});


/** Drive the wizard to the Capability step with one model instrument ("dmm"). */
async function driveToCapability(store: DesktopStore, panel: HTMLElement) {
  const assistant = await openAssistant(panel);
  await createDraft(assistant);
  await stageDriver(assistant);
  await confirmFirstReview(store, assistant);
  await continueTo(assistant); // drivers → model
  await within(assistant).findByTestId("model-editor");
  await addInstrument(assistant);
  await addInitAndParameter(assistant);
  await continueTo(assistant); // model → capability
  await within(assistant).findByTestId("capability-panel");
  return assistant;
}

/** Inspect + confirm one instrument entirely through the UI. */
async function reviewCapabilityViaUi(assistant: HTMLElement, instrument = "dmm") {
  fireEvent.click(within(assistant).getByTestId(`capability-inspect-${instrument}`));
  await within(assistant).findByTestId(`capability-inventory-${instrument}`);
  fireEvent.click(within(assistant).getByTestId(`capability-check-${instrument}`));
  fireEvent.click(within(assistant).getByTestId(`capability-confirm-${instrument}`));
  await within(assistant).findByTestId(`capability-reviewed-${instrument}`);
}

describe("SHA256: webview hash util", () => {
  it("matches FIPS known vectors and Node crypto for UTF-8 inputs", () => {
    expect(sha256HexUtf8("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256HexUtf8("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    for (const input of ["héllo⌀世界", JSON.stringify(["current", "voltage"]), "x".repeat(10_000)]) {
      expect(sha256HexUtf8(input)).toBe(createHash("sha256").update(input, "utf8").digest("hex"));
    }
  });
});

describe("CAP: capability inspect and review", () => {
  it("CAP-1 inspect shows the full inventory with honesty banners, hash binding, and parameter metadata", async () => {
    const { store, panel } = await renderStations();
    const assistant = await driveToCapability(store, panel);

    fireEvent.click(within(assistant).getByTestId("capability-inspect-dmm"));
    const inventory = await within(assistant).findByTestId("capability-inventory-dmm");

    const honesty = within(inventory).getByTestId("capability-honesty-dmm");
    expect(honesty.textContent).toContain("runtimeVerified: false");
    expect(honesty.textContent).toContain("complete: false");
    expect(honesty.textContent).toContain("trustedInventoryCompletion: false");
    expect(within(inventory).getByTestId("capability-honesty-note-dmm").textContent).toContain(
      "clean sandbox exit is not an authenticated inventory completion",
    );
    expect(within(inventory).getByTestId("capability-sandbox-dmm").textContent).toContain(
      "qdevbot.macos-seatbelt · attested: true",
    );
    expect(within(inventory).getByTestId("capability-inventory-id-dmm").textContent).toMatch(/^[a-f0-9]{64}$/);

    const voltage = within(inventory).getByTestId("capability-param-dmm-voltage");
    expect(voltage.textContent).toContain("true");
    expect(voltage.textContent).toContain("Numbers -10…10");
    expect(within(inventory).getByTestId("capability-param-dmm-current")).toBeTruthy();
    expect(within(inventory).getByTestId("capability-suggested-dmm").textContent).toContain("current, voltage");
  });

  it("CAP-2 confirm sends the exact payload — inventoryId and the sha256 of the sorted suggested list", async () => {
    const { store, transport, panel } = await renderStations();
    const assistant = await driveToCapability(store, panel);
    fireEvent.click(within(assistant).getByTestId("capability-inspect-dmm"));
    await within(assistant).findByTestId("capability-inventory-dmm");

    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(within(assistant).getByTestId("capability-check-dmm"));
    fireEvent.click(within(assistant).getByTestId("capability-confirm-dmm"));
    await within(assistant).findByTestId("capability-reviewed-dmm");

    const inventoryId = store.getState().assistant.wizard.capabilities.dmm?.inventory?.inventoryId;
    expect(inventoryId).toBeTruthy();
    const confirmCall = requestSpy.mock.calls.find(
      ([request]) => request.method === "station.assistant.driver.capability.review.confirm",
    );
    expect(confirmCall).toBeTruthy();
    const payload = confirmCall![0].payload as {
      expectedInventoryId: string;
      expectedSuggestedParameterPathsSha256: string;
      confirmed: boolean;
    };
    expect(payload.expectedInventoryId).toBe(inventoryId);
    expect(payload.expectedSuggestedParameterPathsSha256).toBe(
      createHash("sha256").update(JSON.stringify(["current", "voltage"]), "utf8").digest("hex"),
    );
    expect(payload.confirmed).toBe(true);
  });

  it("CAP-3 a failed observation shows the verbatim reason and offers no confirm affordance", async () => {
    const transport = new MockTransport({ latency: 0 });
    transport.nextCapabilityOutcome = "failed";
    const { store, panel } = await renderStations({ transport });
    const assistant = await driveToCapability(store, panel);

    fireEvent.click(within(assistant).getByTestId("capability-inspect-dmm"));
    const failed = await within(assistant).findByTestId("capability-failed-dmm");
    expect(failed.textContent).toContain("source-import-failed");
    expect(within(assistant).queryByTestId("capability-confirm-dmm")).toBeNull();
    expect(within(assistant).queryByTestId("capability-check-dmm")).toBeNull();
  });

  it("CAP-3b an IO-attempt-contaminated observation blocks the confirm button", async () => {
    const transport = new MockTransport({ latency: 0 });
    transport.nextCapabilityOutcome = "attempts";
    const { store, panel } = await renderStations({ transport });
    const assistant = await driveToCapability(store, panel);

    fireEvent.click(within(assistant).getByTestId("capability-inspect-dmm"));
    const attempts = await within(assistant).findByTestId("capability-attempts-dmm");
    expect(attempts.textContent).toContain("network");
    fireEvent.click(within(assistant).getByTestId("capability-check-dmm"));
    expect((within(assistant).getByTestId("capability-confirm-dmm") as HTMLButtonElement).disabled).toBe(true);
  });

  it("CAP-4 a confirm refusal surfaces the verbatim error and requires re-inspect", async () => {
    const transport = new MockTransport({ latency: 0 });
    transport.nextCapabilityConfirmFailure = "Observed parameter list changed before review.";
    const { store, panel } = await renderStations({ transport });
    const assistant = await driveToCapability(store, panel);

    fireEvent.click(within(assistant).getByTestId("capability-inspect-dmm"));
    await within(assistant).findByTestId("capability-inventory-dmm");
    fireEvent.click(within(assistant).getByTestId("capability-check-dmm"));
    fireEvent.click(within(assistant).getByTestId("capability-confirm-dmm"));

    const error = await within(assistant).findByTestId("capability-error-dmm");
    expect(error.textContent).toContain("Observed parameter list changed before review.");
    expect(store.getState().assistant.wizard.capabilities.dmm?.inventory).toBeNull();
    expect(within(assistant).getByTestId("capability-inspect-dmm").textContent).toContain("Re-inspect");
  });

  it("CAP-5 a wrong draft revision fails closed and auto-refreshes", async () => {
    const prefs = createMemoryPrefsStore();
    const { store, client, panel } = await renderStations({ prefs });
    const assistant = await driveToCapability(store, panel);

    // External actor renames the draft, bumping its revision behind the store.
    const draft = store.getState().assistant.wizard.draft!;
    await client.call("station.assistant.draft.save", {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      name: "Renamed outside",
    });

    expect(await store.wizardInspectCapability("dmm")).toBe(false);
    const toast = await screen.findByTestId("toast-warning");
    expect(toast.textContent).toContain("Draft changed — reloaded latest");
    expect(store.getState().assistant.wizard.capabilities.dmm?.inventory ?? null).toBeNull();
    expect(within(assistant).getByTestId("assistant-draft-identity").textContent).toContain("Renamed outside");
    expect(prefs.dump().assistantModelsByDraft?.[draft.draftId]).toBeUndefined();
  });

  it("CAP-6 reload restores the adapter-owned profile candidate, then list/get recover only the exact durable review", async () => {
    const transport = new MockTransport({ latency: 0 });
    const prefs = createMemoryPrefsStore();
    const first = await renderStations({ transport, prefs });
    const assistant = await driveToCapability(first.store, first.panel);
    await reviewCapabilityViaUi(assistant);
    expect(first.store.getState().assistant.wizard.capabilities.dmm?.review).toBeTruthy();

    // Restart: a brand-new store against the same transport and prefs.
    cleanup();
    const requestSpy = vi.spyOn(transport, "request");
    const second = await renderStations({ transport, prefs });
    const reopened = await openAssistant(second.panel);
    const draftId = first.store.getState().assistant.wizard.draft!.draftId;
    fireEvent.click(await within(reopened).findByTestId(`assistant-draft-${draftId}`));
    await within(reopened).findByTestId("attachment-list");
    expect(within(reopened).getByTestId("assistant-model-candidate-restored").textContent).toContain("adapter-owned Station profile");
    expect(second.store.getState().assistant.wizard.model.instruments.map((instrument) => instrument.name)).toEqual(["dmm"]);

    // Restoring the candidate does not restore capability authority by itself.
    // Entering Capability triggers exact adapter list/get recovery.
    await continueTo(reopened); // drivers → model
    await within(reopened).findByTestId("model-inst-dmm");
    await continueTo(reopened); // model → capability
    await within(reopened).findByTestId("capability-recovery-success");
    const recovered = await within(reopened).findByTestId("capability-reviewed-dmm");
    expect(within(recovered).getByTestId("capability-reviewed-honesty-dmm").textContent).toContain("runtimeVerified: false");
    expect(within(recovered).getByTestId("capability-reviewed-honesty-dmm").textContent).toContain("complete: false");
    expect(within(recovered).getByTestId("capability-reviewed-honesty-dmm").textContent).toContain("trustedInventoryCompletion: false");
    expect(reopened.textContent).toContain("1 of 1 instruments reviewed");

    const exactModel = second.store.getState().assistant.wizard.model;
    const draft = second.store.getState().assistant.wizard.draft!;
    const listCall = requestSpy.mock.calls.find(([request]) => request.method === "station.assistant.driver.capability.list");
    expect(listCall?.[0].payload).toEqual({ draftId, expectedRevision: draft.revision, model: exactModel });
    const getCall = requestSpy.mock.calls.find(([request]) => request.method === "station.assistant.driver.capability.get");
    expect(getCall?.[0].payload).toEqual({
      draftId,
      expectedRevision: draft.revision,
      model: exactModel,
      inventoryId: first.store.getState().assistant.wizard.capabilities.dmm!.inventory!.inventoryId,
    });
  });

  it("CAP-7 the preview is gated until every instrument is reviewed, with an explicit checklist", async () => {
    const { store, panel } = await renderStations();
    const assistant = await driveToCapability(store, panel);

    expect(within(assistant).getByTestId("capability-progress").textContent).toContain("0 of 1 instruments reviewed");
    expect((within(assistant).getByTestId("assistant-continue") as HTMLButtonElement).disabled).toBe(true);
    expect(await store.wizardPreview()).toBe(false);
    const toast = await screen.findByTestId("toast-warning");
    expect(toast.textContent).toContain("0 of 1 instruments reviewed");

    await reviewCapabilityViaUi(assistant);
    expect(within(assistant).getByTestId("capability-progress").textContent).toContain("1 of 1 instruments reviewed");
    expect((within(assistant).getByTestId("assistant-continue") as HTMLButtonElement).disabled).toBe(false);
  });

  it("CAP-8 an empty recovery index leaves capability review required", async () => {
    const transport = new MockTransport({ latency: 0 });
    const { store, panel } = await renderStations({ transport });
    const assistant = await driveToCapability(store, panel);
    await reviewCapabilityViaUi(assistant);
    const model = structuredClone(store.getState().assistant.wizard.model);

    transport.capabilityRecoveryRuntimeDrifted = true;
    store.wizardSetModel(model);
    expect(await store.wizardRestoreCapabilityReviews()).toBe(false);
    const error = await within(assistant).findByTestId("capability-recovery-error");
    expect(error.textContent).toContain("No saved capability review matches");
    expect(error.textContent).toContain("Inspect each instrument once");
    expect(store.getState().assistant.wizard.capabilities).toEqual({});
    expect(within(assistant).queryByTestId("capability-reviewed-dmm")).toBeNull();
  });

  it("CAP-9 a recovery transport error accepts nothing and the retry revalidates through list/get", async () => {
    const transport = new MockTransport({ latency: 0 });
    const { store, panel } = await renderStations({ transport });
    const assistant = await driveToCapability(store, panel);
    await reviewCapabilityViaUi(assistant);
    const model = structuredClone(store.getState().assistant.wizard.model);

    store.wizardSetModel(model);
    transport.nextCapabilityRecoveryFailure = "Capability store disconnected.";
    expect(await store.wizardRestoreCapabilityReviews()).toBe(false);
    const error = await within(assistant).findByTestId("capability-recovery-error");
    expect(error.textContent).toContain("Capability store disconnected");
    expect(store.getState().assistant.wizard.capabilities).toEqual({});

    fireEvent.click(within(error).getByText("Reconnect & recover exact reviews"));
    await within(assistant).findByTestId("capability-recovery-success");
    expect(store.getState().assistant.wizard.capabilities.dmm?.review).toBeTruthy();
  });

  it("CAP-10 a late inspect response cannot repopulate capability state after the model changes", async () => {
    const transport = new MockTransport({ latency: 0 });
    const { store, panel } = await renderStations({ transport });
    await driveToCapability(store, panel);
    const originalRequest = transport.request.bind(transport);
    let release!: () => void;
    let responseReady!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { responseReady = resolve; });
    vi.spyOn(transport, "request").mockImplementation(async (request) => {
      const response = await originalRequest(request);
      if (request.method === "station.assistant.driver.capability.inspect") {
        responseReady();
        await gate;
      }
      return response;
    });

    const inspection = store.wizardInspectCapability("dmm");
    await ready;
    store.wizardSetModel({
      ...structuredClone(store.getState().assistant.wizard.model),
      instruments: [{
        ...structuredClone(store.getState().assistant.wizard.model.instruments[0]!),
        parameters: [{ path: "voltage" }, { path: "current" }],
      }],
    });
    release();

    expect(await inspection).toBe(false);
    expect(store.getState().assistant.wizard.capabilities).toEqual({});
  });

  it("CAP-11 a late review confirmation cannot make a changed model appear reviewed", async () => {
    const transport = new MockTransport({ latency: 0 });
    const { store, panel } = await renderStations({ transport });
    const assistant = await driveToCapability(store, panel);
    await store.wizardInspectCapability("dmm");
    await within(assistant).findByTestId("capability-inventory-dmm");
    const originalRequest = transport.request.bind(transport);
    let release!: () => void;
    let responseReady!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { responseReady = resolve; });
    vi.spyOn(transport, "request").mockImplementation(async (request) => {
      const response = await originalRequest(request);
      if (request.method === "station.assistant.driver.capability.review.confirm") {
        responseReady();
        await gate;
      }
      return response;
    });

    const confirmation = store.wizardConfirmCapabilityReview("dmm");
    await ready;
    store.wizardSetModel({
      ...structuredClone(store.getState().assistant.wizard.model),
      instruments: [{
        ...structuredClone(store.getState().assistant.wizard.model.instruments[0]!),
        parameters: [{ path: "voltage" }, { path: "frequency" }],
      }],
    });
    release();

    expect(await confirmation).toBe(false);
    expect(store.getState().assistant.wizard.capabilities).toEqual({});
    expect(store.wizardCapabilityReviewProgress()).toEqual({ reviewed: 0, total: 1 });
  });
});

describe("HAPPY: full assistant journey", () => {
  it("HAPPY-1 draft → File-API stage → reviews → capability → preview → commit → promote → Library row", async () => {
    const { store, panel } = await renderStations();
    const assistant = await openAssistant(panel);
    await createDraft(assistant, "Journey Station");

    // Stage through the browser File API (real source, file attribution).
    fireEvent.click(within(assistant).getByTestId("stage-open"));
    const form = await within(assistant).findByTestId("driver-stage-form");
    fireEvent.change(within(form).getByTestId("stage-source-file"), {
      target: { files: [makeSourceFile(fixtureDriverSourceDmm(), "mock_dmm.py")] },
    });
    await within(form).findByTestId("stage-source-attribution");
    expect((within(form).getByTestId("stage-module") as HTMLInputElement).value).toBe("mock_dmm");
    fireEvent.change(within(form).getByTestId("stage-class"), { target: { value: "MockDmm" } });
    fireEvent.change(within(form).getByTestId("stage-manufacturer"), { target: { value: "Example Instruments" } });
    fireEvent.change(within(form).getByTestId("stage-model"), { target: { value: "DMM-1" } });
    fireEvent.click(within(form).getByTestId("stage-submit"));
    await within(assistant).findByTestId("attachment-list");

    await confirmFirstReview(store, assistant);
    await continueTo(assistant); // drivers → model
    await addInstrument(assistant);
    await addInitAndParameter(assistant);
    await continueTo(assistant); // model → capability
    await within(assistant).findByTestId("capability-panel");
    await reviewCapabilityViaUi(assistant);
    await continueTo(assistant); // capability → preview

    fireEvent.click(within(assistant).getByTestId("preview-generate"));
    await within(assistant).findByTestId("preview-result");
    expect(within(assistant).getByTestId("readiness-driver-verification").textContent).toContain(
      "reviewed-runtime-observation",
    );
    fireEvent.click(within(assistant).getByTestId("preview-commit"));
    await within(assistant).findByTestId("preview-commit-confirm");
    fireEvent.click(within(assistant).getByTestId("preview-commit-yes"));
    await within(assistant).findByTestId("revision-receipt");

    fireEvent.click(within(assistant).getByTestId("revision-promote"));
    await within(assistant).findByTestId("promotion-evidence");
    const revisionId = store.getState().assistant.wizard.revision!.stationRevisionId;
    const row = await within(panel).findByTestId(`station-qdst_${revisionId}`);
    await within(row).findByTestId(`station-promoted-qdst_${revisionId}`);
    expect(within(row).getByTestId(`station-readiness-qdst_${revisionId}`).textContent).not.toBe("ready");
  });
});
