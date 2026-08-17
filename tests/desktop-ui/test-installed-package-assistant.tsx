// @vitest-environment jsdom

import { createHash } from "node:crypto";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import type {
  DesktopInstalledPackageDriverAttachment,
  DesktopRequest,
  DesktopRequestMethod,
  DesktopResponse,
  DesktopResponsePayloads,
  DesktopStationAssistantDraft,
  DesktopStationAssistantImportMigration,
  DesktopStationAssistantProfileCandidate,
} from "../../src/desktop/contract";

afterEach(() => cleanup());

const DRIVER_TYPE = "qcodes.instrument_drivers.mock_instruments.MockDAC";
const INSTRUMENT = "imported_instrument";
const PROVIDER_ID = "reviewed.mock-dac-safety";
const PROVIDER_REVISION = "a".repeat(64);

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Adds only the installed-package branch missing from the general UI mock.
 * The real backend's package authority and sandbox behavior have separate
 * adapter/service tests; this fixture proves the WebView's user journey and
 * exact request routing. */
class InstalledPackageTransport extends MockTransport {
  private pendingReview: DesktopResponsePayloads["station.assistant.driver.package.review"]["review"] | null = null;
  private attachment: DesktopInstalledPackageDriverAttachment | null = null;
  private capabilityReview: DesktopResponsePayloads["station.assistant.driver.package.capability.review.confirm"]["review"] | null = null;
  private importedCandidate: DesktopStationAssistantProfileCandidate | null = null;
  private readonly capabilityInventory: DesktopResponsePayloads["station.assistant.driver.package.capability.inspect"]["inventory"];

  constructor() {
    super({
      latency: 0,
      safetyProviderPackages: [{
        providerId: PROVIDER_ID,
        providerRevision: PROVIDER_REVISION,
        implementationSha256: PROVIDER_REVISION,
        provenance: "station-owned-reviewed-package",
        packageRelativePath: `station-safety/providers/${PROVIDER_ID}/${PROVIDER_REVISION}`,
        valid: true,
        activeResolvable: true,
        issues: [],
      }],
    });
    this.capabilityInventory = {
      schemaVersion: "qdevbot.station-driver-package-capability/1",
      artifactKind: "installed-package",
      inventoryId: hash("package-inventory"),
      driverRevisionId: hash("package-driver-revision"),
      authoritySha256: hash("package-authority"),
      attachmentReviewId: "00000000-0000-4000-8000-000000000002",
      draftId: "",
      draftRevision: 0,
      capabilityContextSha256: hash("package-capability-context"),
      runtimeFingerprintHash: hash("package-runtime"),
      qcodesVersion: "0.56.0",
      structuredModelSha256: hash("package-model"),
      structuredInstrumentSha256: hash("package-instrument"),
      instrumentName: INSTRUMENT,
      sandbox: {
        providerId: "qdevbot.macos-seatbelt",
        sandboxExecutablePath: "/usr/bin/sandbox-exec",
        sandboxExecutableSha256: hash("sandbox-exec"),
        policySha256: hash("sandbox-policy"),
        workerSha256: hash("sandbox-worker"),
        attested: true,
      },
      policySha256: hash("capability-policy"),
      workerSha256: hash("capability-worker"),
      observedAt: "2026-08-06T01:00:00.000Z",
      observationStatus: "observed",
      trustedInventoryCompletion: false,
      complete: false,
      runtimeVerified: false,
      instrumentInstantiated: true,
      snapshotUpdateFalse: true,
      externalIoAllowed: false,
      parameters: [{
        path: "ch01.voltage",
        name: "voltage",
        kind: "parameter",
        label: "Channel 1 voltage",
        unit: "V",
        gettable: true,
        settable: true,
        snapshotGet: false,
        snapshotValue: false,
        snapshotExclude: false,
        validator: { kind: "Numbers", min: -10, max: 10 },
      }],
      submodules: [{ path: "ch01", kind: "channel" }],
      attempts: [],
      attemptsTruncated: false,
      issues: [],
      truncation: null,
      suggestedParameterPaths: ["ch01.voltage"],
      allowedParameterPaths: [],
    };
  }

  private success<M extends DesktopRequestMethod>(
    request: DesktopRequest<M>,
    payload: DesktopResponsePayloads[M],
  ): DesktopResponse<M> {
    return {
      schemaVersion: request.schemaVersion,
      requestId: request.requestId,
      sessionId: request.sessionId,
      ok: true,
      payload,
    };
  }

  private packageDraft(draft: DesktopStationAssistantDraft): DesktopStationAssistantDraft {
    return {
      ...draft,
      importSource: draft.importSource ? {
        ...draft.importSource,
        instruments: [{ name: INSTRUMENT, driverType: DRIVER_TYPE }],
      } : undefined,
      installedPackageDriverAttachments: this.attachment ? [structuredClone(this.attachment)] : [],
    };
  }

  private async baseDraft(request: DesktopRequest): Promise<DesktopStationAssistantDraft> {
    const draftId = (request.payload as { draftId: string }).draftId;
    const response = await super.request({
      ...request,
      method: "station.assistant.candidate.get",
      payload: { draftId },
    } as DesktopRequest<"station.assistant.candidate.get">) as DesktopResponse<"station.assistant.candidate.get">;
    if (!response.ok || !response.payload) throw new Error(response.error?.message ?? "Mock draft unavailable");
    return this.packageDraft(response.payload.draft);
  }

  private migration(draft: DesktopStationAssistantDraft): DesktopStationAssistantImportMigration {
    if (!this.attachment) {
      const authority = { draftId: draft.draftId, draftRevision: draft.revision, state: "missing" };
      return {
        schemaVersion: "qdevbot.station-import-migration/1",
        draftId: draft.draftId,
        draftRevision: draft.revision,
        stationId: draft.importSource!.stationId,
        stationProfileSha256: draft.importSource!.stationProfileSha256,
        controlDescriptorSha256: null,
        migrationSha256: hash(JSON.stringify(authority)),
        status: "waiting-for-drivers",
        instruments: [{ name: INSTRUMENT, driverType: DRIVER_TYPE, bindingStatus: "missing", matches: [] }],
        bindings: [],
        model: null,
        issues: [],
        userDriverCodeExecuted: false,
      };
    }
    const capabilityReviewed = Boolean(this.capabilityReview);
    const binding = {
      artifactKind: "installed-package" as const,
      instrumentName: INSTRUMENT,
      importedDriverType: DRIVER_TYPE,
      attachmentId: this.attachment.attachmentId,
      driverRevisionId: this.attachment.driverRevisionId,
      authoritySha256: this.attachment.driver.authoritySha256,
      reviewId: this.attachment.driverReview.reviewId,
      reviewedDigest: this.attachment.driverReview.reviewedDigest,
      ...(this.capabilityReview ? {
        capabilityInventoryId: this.capabilityInventory.inventoryId,
        capabilityReviewId: this.capabilityReview.reviewId,
        reviewedParameterPathsSha256: this.capabilityReview.reviewedParameterPathsSha256,
        structuredModelSha256: this.capabilityInventory.structuredModelSha256,
        capabilityContextSha256: this.capabilityInventory.capabilityContextSha256,
      } : {}),
    };
    const model = capabilityReviewed ? {
      schemaVersion: "qdevbot.station-yaml-builder/1" as const,
      instruments: [{
        name: INSTRUMENT,
        driverRevisionId: this.attachment.driverRevisionId,
        init: [{ name: "num_channels", value: { kind: "number" as const, value: 1 } }],
        parameters: [{ path: "ch01.voltage", label: "Channel 1 voltage", unit: "V" }],
      }],
    } : null;
    const authority = { draftId: draft.draftId, draftRevision: draft.revision, binding, model };
    return {
      schemaVersion: "qdevbot.station-import-migration/2",
      draftId: draft.draftId,
      draftRevision: draft.revision,
      stationId: draft.importSource!.stationId,
      stationProfileSha256: draft.importSource!.stationProfileSha256,
      controlDescriptorSha256: null,
      migrationSha256: hash(JSON.stringify(authority)),
      status: capabilityReviewed ? "ready" : "waiting-for-capabilities",
      instruments: [{
        name: INSTRUMENT,
        driverType: DRIVER_TYPE,
        bindingStatus: capabilityReviewed ? "bound" : "capability-review-required",
        matches: [{
          artifactKind: "installed-package",
          attachmentId: this.attachment.attachmentId,
          driverRevisionId: this.attachment.driverRevisionId,
          reviewId: this.attachment.driverReview.reviewId,
          reviewStatus: "confirmed",
        }],
      }],
      bindings: [binding],
      model,
      issues: capabilityReviewed ? [] : [{
        severity: "warning",
        code: "IMPORT_PACKAGE_CAPABILITY_REVIEW_REQUIRED",
        path: `$.stationYaml.instruments.${INSTRUMENT}.type`,
        message: "Review the installed package parameters.",
      }],
      userDriverCodeExecuted: false,
    };
  }

  override async request(request: DesktopRequest): Promise<DesktopResponse> {
    if (request.method === "station.assistant.import.open") {
      const response = await super.request(request) as DesktopResponse<"station.assistant.import.open">;
      if (response.ok && response.payload) response.payload.draft = this.packageDraft(response.payload.draft);
      return response;
    }
    if (request.method === "station.assistant.import.migration.get") {
      const typed = request as DesktopRequest<"station.assistant.import.migration.get">;
      const draft = await this.baseDraft(typed);
      return this.success(typed, {
        draft,
        migration: this.migration(draft),
        reviewedPackageCapabilities: this.capabilityReview
          ? [{ inventory: structuredClone(this.capabilityInventory), review: structuredClone(this.capabilityReview) }]
          : [],
      });
    }
    if (request.method === "station.assistant.candidate.get" && this.importedCandidate) {
      const typed = request as DesktopRequest<"station.assistant.candidate.get">;
      const draft = await this.baseDraft(typed);
      if (draft.draftId === this.importedCandidate.draftId) {
        return this.success(typed, {
          draft,
          candidate: structuredClone(this.importedCandidate),
          stale: this.importedCandidate.draftRevision !== draft.revision,
        });
      }
    }
    if (request.method === "station.assistant.driver.package.review") {
      const typed = request as DesktopRequest<"station.assistant.driver.package.review">;
      const draft = await this.baseDraft({ ...typed, payload: { draftId: typed.payload.draftId } } as DesktopRequest);
      const authority = {
        schemaVersion: "qdevbot.installed-package-driver/1" as const,
        importedDriverType: DRIVER_TYPE,
        distribution: "qcodes",
        version: "0.56.0",
        moduleName: "qcodes.instrument_drivers.mock_instruments",
        className: "MockDAC",
        moduleRelativePath: "qcodes/instrument_drivers/mock_instruments.py",
        moduleSourceSha256: hash("mock-instruments-source"),
        moduleSourceSize: 4_096,
        staticScanPolicyRevision: "qdevbot.driver-static-scan/2" as const,
        staticScanSha256: hash("mock-instruments-static-scan"),
        staticScan: {
          userDriverCodeExecuted: false as const,
          entryPointFound: true,
          classNames: ["MockDAC"],
          imports: ["qcodes.instrument"],
          parameterHints: [],
          publicMethods: [],
          requiresRuntimeInstantiationForCapabilities: true as const,
          constructorState: "declared" as const,
          keywordConstructorArguments: ["name", "num_channels"],
          requiredKeywordConstructorArguments: ["name"],
          positionalOnlyConstructorArguments: [],
          requiredPositionalOnlyArguments: [],
          variadicPositional: false,
          variadicKeyword: false,
        },
        runtimeFingerprintHash: hash("package-runtime"),
        pythonExecutableRealPath: "/mock/runtime/bin/python",
        pythonExecutableSha256: hash("mock-python"),
        packageArtifact: {
          version: "0.56.0",
          metadataSha256: hash("qcodes-metadata"),
          recordSha256: hash("qcodes-record"),
          installedFilesSha256: hash("qcodes-installed-files"),
          recordVerified: true as const,
          editable: false,
        },
      };
      this.pendingReview = {
        schemaVersion: "qdevbot.installed-package-driver-review/1",
        draftId: draft.draftId,
        draftRevision: draft.revision,
        authority,
        sourcePreview: "class MockDAC(Instrument):\n    pass\n",
        sourcePreviewTruncated: false,
        userDriverCodeExecuted: false,
        reviewToken: hash("package-review-token"),
        expiresAt: "2026-08-06T02:00:00.000Z",
      };
      return this.success(typed, { review: structuredClone(this.pendingReview) });
    }
    if (request.method === "station.assistant.driver.package.attach") {
      const typed = request as DesktopRequest<"station.assistant.driver.package.attach">;
      if (!this.pendingReview || typed.payload.reviewToken !== this.pendingReview.reviewToken || typed.payload.confirmed !== true) {
        throw new Error("Exact package review token was not confirmed.");
      }
      const current = await this.baseDraft({ ...typed, payload: { draftId: typed.payload.draftId } } as DesktopRequest);
      const savedResponse = await super.request({
        ...typed,
        method: "station.assistant.draft.save",
        payload: { draftId: current.draftId, expectedRevision: current.revision, name: current.name },
      } as DesktopRequest<"station.assistant.draft.save">) as DesktopResponse<"station.assistant.draft.save">;
      if (!savedResponse.ok || !savedResponse.payload) throw new Error(savedResponse.error?.message ?? "Draft update failed");
      const reviewedDigest = hash("package-reviewed-digest");
      this.attachment = {
        artifactKind: "installed-package",
        attachmentId: "00000000-0000-4000-8000-000000000001",
        driverRevisionId: hash("package-driver-revision"),
        driver: {
          schemaVersion: "qdevbot.installed-package-driver-revision/1",
          driverRevisionId: hash("package-driver-revision"),
          authoritySha256: hash("package-authority"),
          authority: this.pendingReview.authority,
          reviewedDigest,
          reviewPolicyRevision: "qdevbot.installed-package-driver-review/1",
          createdAt: "2026-08-06T01:01:00.000Z",
        },
        driverReview: {
          schemaVersion: "qdevbot.installed-package-driver-confirmation/1",
          reviewId: "00000000-0000-4000-8000-000000000002",
          draftId: current.draftId,
          attachmentId: "00000000-0000-4000-8000-000000000001",
          driverRevisionId: hash("package-driver-revision"),
          authoritySha256: hash("package-authority"),
          reviewedDigest,
          confirmed: true,
          reviewer: "local-user",
          confirmedAt: "2026-08-06T01:01:00.000Z",
        },
        reviewStatus: "confirmed",
      };
      const draft = this.packageDraft(savedResponse.payload.draft);
      this.pendingReview = null;
      return this.success(typed, { draft, attachment: structuredClone(this.attachment) });
    }
    if (request.method === "station.assistant.driver.package.capability.inspect") {
      const typed = request as DesktopRequest<"station.assistant.driver.package.capability.inspect">;
      const draft = await this.baseDraft({ ...typed, payload: { draftId: typed.payload.draftId } } as DesktopRequest);
      this.capabilityInventory.draftId = draft.draftId;
      this.capabilityInventory.draftRevision = draft.revision;
      return this.success(typed, { inventory: structuredClone(this.capabilityInventory) });
    }
    if (request.method === "station.assistant.driver.package.capability.review.confirm") {
      const typed = request as DesktopRequest<"station.assistant.driver.package.capability.review.confirm">;
      this.capabilityReview = {
        schemaVersion: "qdevbot.station-driver-package-capability-review/1",
        artifactKind: "installed-package",
        reviewId: hash("package-capability-review"),
        inventoryId: this.capabilityInventory.inventoryId,
        driverRevisionId: this.capabilityInventory.driverRevisionId,
        authoritySha256: this.capabilityInventory.authoritySha256,
        attachmentReviewId: this.capabilityInventory.attachmentReviewId,
        draftId: this.capabilityInventory.draftId,
        draftRevision: this.capabilityInventory.draftRevision,
        capabilityContextSha256: this.capabilityInventory.capabilityContextSha256,
        runtimeFingerprintHash: this.capabilityInventory.runtimeFingerprintHash,
        structuredModelSha256: this.capabilityInventory.structuredModelSha256,
        reviewedParameterPathsSha256: typed.payload.expectedSuggestedParameterPathsSha256,
        reviewer: "local-user",
        confirmed: true,
        confirmedAt: "2026-08-06T01:02:00.000Z",
        allowedParameterPaths: [...this.capabilityInventory.suggestedParameterPaths],
      };
      return this.success(typed, { review: structuredClone(this.capabilityReview) });
    }
    if (request.method === "station.assistant.import.migration.apply") {
      const typed = request as DesktopRequest<"station.assistant.import.migration.apply">;
      const draft = await this.baseDraft({ ...typed, payload: { draftId: typed.payload.draftId } } as DesktopRequest);
      const migration = this.migration(draft);
      if (migration.schemaVersion !== "qdevbot.station-import-migration/2" || migration.status !== "ready" || !migration.model) {
        throw new Error("Package migration is not ready.");
      }
      const authority = {
        schemaVersion: "qdevbot.station-assistant-candidate/2" as const,
        draftId: draft.draftId,
        draftRevision: draft.revision,
        candidateRevision: 1,
        model: migration.model,
        controlDescriptor: typed.payload.controlDescriptor,
        importAuthority: {
          schemaVersion: "qdevbot.station-import-authority/2" as const,
          stationId: migration.stationId,
          stationProfileSha256: migration.stationProfileSha256,
          controlDescriptorSha256: null,
          migrationPolicyRevision: "qdevbot.station-import-migration/2" as const,
          migrationSha256: migration.migrationSha256,
          qcodesVersion: "0.56.0",
          qcodesSchemaSha256: hash("qcodes-schema"),
          pythonExecutableSha256: hash("mock-python"),
          bindings: migration.bindings,
        },
        updatedAt: "2026-08-06T01:03:00.000Z",
      };
      const candidate: DesktopStationAssistantProfileCandidate = {
        ...authority,
        candidateSha256: hash(JSON.stringify(authority)),
      };
      this.importedCandidate = structuredClone(candidate);
      return this.success(typed, { draft, candidate, migration });
    }
    const response = await super.request(request);
    if (
      response.ok && response.payload &&
      ["station.assistant.candidate.get", "station.assistant.driver.attachment.list"].includes(request.method)
    ) {
      const payload = response.payload as { draft: DesktopStationAssistantDraft };
      payload.draft = this.packageDraft(payload.draft);
    }
    return response;
  }
}

class MixedDriverTransport extends InstalledPackageTransport {
  override async request(request: DesktopRequest): Promise<DesktopResponse> {
    const response = await super.request(request);
    if (request.method === "station.assistant.import.migration.get" && response.ok && response.payload) {
      const migration = (response.payload as { migration: DesktopStationAssistantImportMigration }).migration;
      migration.instruments.push({
        name: "remaining_instrument",
        driverType: "qcodes.instrument_drivers.mock_instruments.MockParabola",
        bindingStatus: "missing",
        matches: [],
      });
      migration.status = "waiting-for-drivers";
    }
    return response;
  }
}

async function renderImportedPackageAssistant(transport = new InstalledPackageTransport()) {
  transport.setManagedState("not-installed");
  transport.clearEnvironmentSelection();
  const requestSpy = vi.spyOn(transport, "request");
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  render(<StoreProvider value={store}><App /></StoreProvider>);
  await screen.findByTestId("agent-pane");
  fireEvent.click(screen.getByTestId("nav-home"));
  await screen.findByTestId("recent-projects");
  fireEvent.click(screen.getByTestId("action-stations"));
  const panel = await screen.findByTestId("welcome-stations");
  fireEvent.click(within(panel).getByTestId("station-peer-import"));
  const form = await within(panel).findByTestId("import-station-form");
  fireEvent.change(within(form).getByRole("textbox", { name: "Station file path" }), { target: { value: "/tmp/mockdac.yaml" } });
  fireEvent.change(within(form).getByRole("textbox", { name: "Import station name" }), { target: { value: "Installed package Station" } });
  fireEvent.click(within(form).getByRole("button", { name: "Import", exact: true }));
  return { transport, store, requestSpy, assistant: await within(panel).findByTestId("station-assistant") };
}

describe("PKG-UI: imported installed-package Station journey", () => {
  it("batches matching Driver instance inspection and confirmation without duplicate work", async () => {
    const store = new DesktopStore(
      new DesktopClient(new MockTransport({ latency: 0 })),
      { prefs: createMemoryPrefsStore() },
    );
    const inspectOne = vi.spyOn(store, "wizardInspectInstalledPackageCapability").mockResolvedValue(true);
    const confirmOne = vi.spyOn(store, "wizardConfirmInstalledPackageCapability").mockResolvedValue(true);

    expect(await store.wizardInspectInstalledPackageCapabilities(["mock_dac1", "mock_dac2", "mock_dac1"])).toBe(true);
    expect(inspectOne.mock.calls.map(([name]) => name)).toEqual(["mock_dac1", "mock_dac2"]);
    expect(await store.wizardConfirmInstalledPackageCapabilities(["mock_dac1", "mock_dac2", "mock_dac1"])).toBe(true);
    expect(confirmOne.mock.calls.map(([name]) => name)).toEqual(["mock_dac1", "mock_dac2"]);

    inspectOne.mockReset().mockResolvedValueOnce(false);
    expect(await store.wizardInspectInstalledPackageCapabilities(["mock_dac1", "mock_dac2"])).toBe(false);
    expect(inspectOne).toHaveBeenCalledTimes(1);
  });

  it("keeps parameter inspection unavailable until every required driver is attached", async () => {
    const { assistant } = await renderImportedPackageAssistant(new MixedDriverTransport());

    fireEvent.click(await within(assistant).findByTestId(`installed-package-review-open-${INSTRUMENT}`));
    const review = await within(assistant).findByTestId("installed-package-review");
    fireEvent.click(within(review).getByTestId("installed-package-review-check"));
    fireEvent.click(within(review).getByTestId("installed-package-attach"));

    await waitFor(() => {
      expect(within(assistant).getByTestId(`imported-binding-status-${INSTRUMENT}`).textContent).toBe("parameter review needed");
    });
    expect(within(assistant).queryByTestId(`installed-package-capability-inspect-${INSTRUMENT}`)).toBeNull();
    expect(within(assistant).getByTestId(`imported-instrument-${INSTRUMENT}`).textContent).toContain(
      "Attach the remaining Station drivers before reviewing parameters.",
    );
  });

  it("reviews exact package authority, reviews sandboxed parameters, and reaches the imported capability gate", async () => {
    const { store, requestSpy, assistant } = await renderImportedPackageAssistant();

    await within(assistant).findByTestId(`imported-binding-status-${INSTRUMENT}`);
    expect(within(assistant).getByTestId(`imported-binding-status-${INSTRUMENT}`).textContent).toBe("driver needed");
    fireEvent.click(within(assistant).getByTestId(`installed-package-review-open-${INSTRUMENT}`));

    const review = await within(assistant).findByTestId("installed-package-review");
    expect(within(review).getByTestId("installed-package-distribution").textContent).toContain("qcodes 0.56.0");
    expect(within(review).getByTestId("installed-package-source-preview").textContent).toContain("class MockDAC");
    expect(review.textContent).toContain("userDriverCodeExecuted: false");
    expect((within(review).getByTestId("installed-package-attach") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(review).getByTestId("installed-package-review-check"));
    fireEvent.click(within(review).getByTestId("installed-package-attach"));

    await waitFor(() => {
      expect(within(assistant).getByTestId(`imported-binding-status-${INSTRUMENT}`).textContent).toBe("parameter review needed");
    });
    fireEvent.click(within(assistant).getByTestId(`installed-package-capability-inspect-${INSTRUMENT}`));
    const capability = await within(assistant).findByTestId(`installed-package-capability-${INSTRUMENT}`);
    expect(within(capability).getByTestId(`installed-package-capability-honesty-${INSTRUMENT}`).textContent).toContain("externalIoAllowed: false");
    expect(within(capability).getByTestId(`installed-package-parameters-${INSTRUMENT}`).textContent).toContain("ch01.voltage");
    fireEvent.click(within(capability).getByTestId(`installed-package-capability-check-${INSTRUMENT}`));
    fireEvent.click(within(capability).getByTestId(`installed-package-capability-confirm-${INSTRUMENT}`));

    await waitFor(() => {
      expect(within(assistant).getByTestId(`imported-binding-status-${INSTRUMENT}`).textContent).toBe("driver ready");
    });
    expect(within(assistant).getByTestId("assistant-import-migration-status").textContent).toContain("ready");
    const preview = await within(assistant).findByTestId("preview-panel");
    expect((within(preview).getByTestId("preview-generate") as HTMLButtonElement).disabled).toBe(false);
    expect(within(preview).getByTestId("preview-health-readback").textContent).toContain("ch01.voltage");
    const readbackValue = JSON.stringify([INSTRUMENT, "ch01.voltage"]);
    fireEvent.change(within(preview).getByTestId("preview-provider-select"), {
      target: { value: `${PROVIDER_ID}/${PROVIDER_REVISION}` },
    });
    fireEvent.change(within(preview).getByTestId("preview-health-readback"), { target: { value: readbackValue } });
    fireEvent.change(within(preview).getByTestId("preview-final-readback"), { target: { value: readbackValue } });
    fireEvent.click(within(preview).getByTestId("preview-provider-use"));
    await act(async () => {
      await store.wizardSaveCandidate();
    });
    const applyRequests = requestSpy.mock.calls
      .map(([request]) => request)
      .filter((request) => request.method === "station.assistant.import.migration.apply");
    expect(applyRequests.at(-1)?.payload).toMatchObject({
      controlDescriptor: {
        safetyProvider: { providerId: PROVIDER_ID, providerRevision: PROVIDER_REVISION },
      },
    });

    const methods = requestSpy.mock.calls.map(([request]) => request.method);
    expect(methods.indexOf("runtime.managed.install")).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf("runtime.managed.install")).toBeLessThan(methods.indexOf("station.import"));
    expect(methods).toContain("station.assistant.driver.package.review");
    expect(methods).toContain("station.assistant.driver.package.attach");
    expect(methods).toContain("station.assistant.driver.package.capability.inspect");
    expect(methods).toContain("station.assistant.driver.package.capability.review.confirm");
    expect(methods).not.toContain("station.assistant.driver.capability.inspect");
    expect(store.wizardCapabilityReviewProgress()).toEqual({ reviewed: 1, total: 1 });

    const draftId = store.getState().assistant.wizard.draft!.draftId;
    await act(async () => {
      expect(await store.wizardLoadDraft(draftId)).toBe(true);
      store.wizardGoToStep("preview");
    });
    const restoredPreview = await within(assistant).findByTestId("preview-panel");
    expect(within(restoredPreview).getByTestId(
      `preview-safety-enable-${INSTRUMENT}-ch01.voltage`,
    )).toBeTruthy();
  });
});
