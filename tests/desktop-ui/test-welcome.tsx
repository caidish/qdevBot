// @vitest-environment jsdom
/**
 * WEL/NAV tests from the PRD gap matrix: launch restore, Recent Projects as
 * the primary path (keyboard included), progressive secondary flows,
 * existing-directory initialization confirmation, Home/Close navigation.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { fixturePromotedStation, fixtureStations } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import type { DesktopStationSummary } from "../../src/desktop/contract";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Boot the app. Launch restore reopens the last available Project → workspace. */
async function renderBooted(latency = 0, stations?: DesktopStationSummary[]) {
  const transport = new MockTransport({ latency, ...(stations ? { stations } : {}) });
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  await screen.findByTestId("agent-pane");
  return { store, transport, client };
}

/** Boot, then explicitly stop/close the active Project to test idle Home. */
async function renderWelcome(latency = 0, stations?: DesktopStationSummary[]) {
  const ctx = await renderBooted(latency, stations);
  fireEvent.click(screen.getByTestId("nav-close-project"));
  fireEvent.click(await screen.findByTestId("close-stop-close"));
  await screen.findByTestId("recent-projects");
  return ctx;
}

describe("NAV: launch restore and navigation", () => {
  it("NAV-1 reopens the last available Project at launch (PRD launch restore)", async () => {
    await renderBooted();
    expect(screen.getByTestId("project-name").textContent).toBe("Auto Tip Measurement");
    expect(screen.getByTestId("topbar-crumb").textContent).toContain("auto-tip");
  });

  it("NAV-2 Home keeps the active Project explicit, then Stop & Close resets state", async () => {
    const { store } = await renderBooted();
    fireEvent.click(screen.getByTestId("nav-home"));
    await screen.findByTestId("recent-projects");
    expect(store.getState().screen).toBe("welcome");
    expect(screen.getByTestId("active-project-card").textContent).toContain("Instrument control is still running");
    expect((screen.getByTestId("recent-proj-fixture-0002") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("close-active-project"));
    fireEvent.click(await screen.findByTestId("close-stop-close"));
    await screen.findByTestId("recent-projects");
    expect(store.getState().project).toBeNull();
    expect(store.getState().runtime).toBeNull();
  });

  it("NAV-2b closes a stopped Project in place with immediate progress", async () => {
    const { store } = await renderBooted(25);
    const experimentId = store.getState().runtime?.controlExperimentId;
    expect(experimentId).toBeTruthy();
    await act(async () => {
      await store.stopExperiment(experimentId!, false);
    });
    act(() => store.goHome());
    const closeButton = await screen.findByTestId("close-active-project") as HTMLButtonElement;

    fireEvent.click(closeButton);

    expect(closeButton.disabled).toBe(true);
    expect(closeButton.textContent).toBe("Closing…");
    expect(screen.queryByTestId("agent-pane")).toBeNull();
    await waitFor(() => expect(store.getState().project).toBeNull());
    expect(await screen.findByTestId("recent-projects")).toBeTruthy();
  });

  it("NAV-3 Back from Settings returns to the previous screen", async () => {
    await renderBooted();
    fireEvent.click(screen.getByTestId("topbar-settings"));
    await screen.findByTestId("save-provider-form");
    fireEvent.click(screen.getByTestId("settings-back"));
    await screen.findByTestId("agent-pane");
  });

  it("NAV-4 native product menu routes Home, Stations, and Settings through the real store", async () => {
    const transport = new MockTransport({ latency: 0 });
    let navigate: ((target: "home" | "stations" | "settings") => void) | undefined;
    Object.assign(transport, {
      pickDirectory: async () => null,
      onNavigation(listener: typeof navigate) { navigate = listener; },
    });
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    render(
      <StoreProvider value={store}>
        <App />
      </StoreProvider>,
    );
    await screen.findByTestId("agent-pane");

    act(() => navigate?.("stations"));
    await waitFor(() => expect(screen.getByTestId("action-stations").getAttribute("aria-expanded")).toBe("true"));
    act(() => navigate?.("settings"));
    await screen.findByRole("heading", { name: "Settings" });
    act(() => navigate?.("home"));
    await screen.findByRole("heading", { name: "QDevBot Desktop" });
    expect(store.getState().welcomeSection).toBeNull();
  });
});

describe("WEL: Welcome information architecture", () => {
  it("WEL-1 offers Recent Projects as the primary path plus four secondary actions", async () => {
    await renderWelcome();
    expect(screen.getByTestId("recent-projects")).toBeTruthy();
    expect(screen.getByTestId("action-open")).toBeTruthy();
    expect(screen.getByTestId("action-new")).toBeTruthy();
    expect(screen.getByTestId("action-tutorial")).toBeTruthy();
    expect(screen.getByTestId("action-stations")).toBeTruthy();
    expect(screen.getByTestId("open-settings")).toBeTruthy();
    expect(screen.getByRole("status", { name: "Status notifications" })).toBeTruthy();
    // Secondary flows are collapsed by default.
    expect(screen.queryByTestId("open-project-form")).toBeNull();
    fireEvent.click(screen.getByTestId("action-stations"));
    const stationsHeading = await screen.findByRole("heading", { name: "Stations" });
    await waitFor(() => expect(document.activeElement).toBe(stationsHeading));
  });

  it("WEL-2 marks unavailable recents and refuses them without faking success", async () => {
    const { store } = await renderWelcome();
    const missing = screen.getByTestId("recent-proj-fixture-0003");
    expect(missing.textContent).toContain("missing");
    fireEvent.click(missing);
    await screen.findByTestId("toast-warning");
    expect(store.getState().screen).toBe("welcome");
  });

  it("WEL-3 recents are keyboard navigable (arrows + Enter)", async () => {
    await renderWelcome();
    const listbox = screen.getByTestId("recent-projects");
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    fireEvent.keyDown(listbox, { key: "Enter" });
    await screen.findByTestId("agent-pane");
    expect(screen.getByTestId("project-name").textContent).toBe("Field calibration");
  });

  it("WEL-3B pins, soft-deletes, and restores a Project without deleting its files", async () => {
    await renderWelcome();
    let recent = screen.getByTestId("recent-proj-fixture-0001");
    let row = recent.parentElement!;
    fireEvent.click(within(row).getByLabelText("Manage Auto Tip Measurement"));
    fireEvent.click(within(row).getByRole("button", { name: "Pin" }));
    await waitFor(() => expect(screen.getByTestId("recent-proj-fixture-0001").textContent).toContain("★"));

    recent = screen.getByTestId("recent-proj-fixture-0001");
    row = recent.parentElement!;
    fireEvent.click(within(row).getByLabelText("Manage Auto Tip Measurement"));
    fireEvent.click(within(row).getByRole("button", { name: "Move to Recently Deleted" }));
    await waitFor(() => expect(screen.queryByTestId("recent-proj-fixture-0001")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /show archived and deleted/i }));
    const pastName = await screen.findByText("Auto Tip Measurement");
    fireEvent.click(within(pastName.closest(".qdb-recent-row") as HTMLElement).getByRole("button", { name: "Restore" }));
    await screen.findByTestId("recent-proj-fixture-0001");
  });

  it("WEL-4 Open Project validates and surfaces backend errors inline", async () => {
    await renderWelcome();
    fireEvent.click(screen.getByTestId("action-open"));
    const form = await screen.findByTestId("open-project-form");
    fireEvent.click(within(form).getByText("Open"));
    await screen.findByTestId("welcome-error");

    fireEvent.change(screen.getByLabelText("Project directory"), {
      target: { value: "/Users/scientist/Projects/auto-tip" },
    });
    fireEvent.click(within(form).getByText("Open"));
    await screen.findByTestId("agent-pane");
  });

  it("WEL-5 uninitialized directory requires explicit initialization confirmation", async () => {
    await renderWelcome();
    fireEvent.click(screen.getByTestId("action-open"));
    await screen.findByTestId("open-project-form");
    fireEvent.change(screen.getByLabelText("Project directory"), {
      target: { value: "/Users/scientist/Projects/uninitialized-lab" },
    });
    fireEvent.click(screen.getByText("Open"));

    const confirm = await screen.findByTestId("init-confirm");
    expect(confirm.textContent).toContain("experiments/");
    expect(confirm.textContent).toContain(".qdevbot/");

    fireEvent.click(screen.getByTestId("init-confirm-yes"));
    await screen.findByTestId("agent-pane");
    expect(screen.getByTestId("project-name").textContent).toBe("uninitialized-lab");
  });

  it("WEL-6 New Project reviews the resolved path before creating", async () => {
    await renderWelcome();
    fireEvent.click(screen.getByTestId("action-new"));
    await screen.findByTestId("new-project-form");
    fireEvent.click(screen.getByTestId("new-project-browse"));
    await waitFor(() => expect((screen.getByLabelText("New project directory") as HTMLInputElement).value).toBe(
      "/Users/scientist/Projects/picked-from-picker",
    ));
    fireEvent.click(screen.getByText("Review"));
    await screen.findByTestId("welcome-error");

    fireEvent.change(screen.getByLabelText("New project directory"), {
      target: { value: "/Users/scientist/Projects/field-calibration" },
    });
    fireEvent.change(screen.getByLabelText("New project name"), { target: { value: "Field calibration" } });
    fireEvent.click(screen.getByText("Review"));

    const review = await screen.findByTestId("new-project-review");
    expect(review.textContent).toContain("/Users/scientist/Projects/field-calibration");
    fireEvent.click(screen.getByTestId("new-project-confirm"));
    await screen.findByTestId("agent-pane");
    expect(screen.getByTestId("project-name").textContent).toBe("Field calibration");
  });

  it("WEL-7 tutorial creates its sample Project through tutorial.create", async () => {
    await renderWelcome();
    fireEvent.click(screen.getByTestId("action-tutorial"));
    await screen.findByTestId("run-tutorial");
    fireEvent.click(screen.getByTestId("run-tutorial-button"));
    await screen.findByTestId("agent-pane");
    expect(screen.getByTestId("project-name").textContent).toContain("Tutorial");
  });

  it("WEL-7B installs and selects the packaged runtime before Tutorial creation on a clean profile", async () => {
    const { transport } = await renderWelcome();
    transport.setManagedState("not-installed");
    transport.clearEnvironmentSelection();
    const requests = vi.spyOn(transport, "request");

    fireEvent.click(screen.getByTestId("action-tutorial"));
    fireEvent.click(await screen.findByTestId("run-tutorial-button"));
    await screen.findByTestId("agent-pane");

    const methods = requests.mock.calls.map(([request]) => request.method);
    expect(methods).toContain("runtime.managed.status");
    expect(methods).toContain("runtime.managed.install");
    expect(methods.indexOf("runtime.managed.install")).toBeLessThan(methods.indexOf("tutorial.create"));
    const installRequest = requests.mock.calls.find(([request]) => request.method === "runtime.managed.install")?.[0];
    expect(installRequest?.payload).toEqual({});
  });

  it("WEL-7C updates a selected managed runtime before opening a Project with the same package version", async () => {
    const { transport } = await renderWelcome();
    transport.setManagedState("update-available");
    const requests = vi.spyOn(transport, "request");

    fireEvent.click(screen.getByTestId("action-tutorial"));
    fireEvent.click(await screen.findByTestId("run-tutorial-button"));
    await screen.findByTestId("agent-pane");

    const methods = requests.mock.calls.map(([request]) => request.method);
    expect(methods.indexOf("runtime.managed.install")).toBeGreaterThanOrEqual(0);
    expect(methods.indexOf("runtime.managed.install")).toBeLessThan(methods.indexOf("tutorial.create"));
    expect(requests.mock.calls.find(([request]) => request.method === "runtime.managed.install")?.[0].payload).toEqual({});
  });

  it("WEL-8 station panel lists Stations and imports/adds endpoints via contract", async () => {
    await renderWelcome();
    fireEvent.click(screen.getByTestId("action-stations"));
    const panel = await screen.findByTestId("welcome-stations");
    await within(panel).findByTestId("station-station-sim-01");
    expect(within(panel).queryByTestId("station-import-setup-station-real-02")).toBeNull();

    fireEvent.click(within(panel).getByTestId("station-peer-import"));
    fireEvent.change(within(panel).getByLabelText("Station file path"), {
      target: { value: "/Users/scientist/stations/squid-lab/station.yaml" },
    });
    fireEvent.change(within(panel).getByLabelText("Import station name"), { target: { value: "SQUID Lab Station" } });
    fireEvent.click(within(panel).getByText("Import"));
    await within(panel).findByText("SQUID Lab Station");
    const importSource = await within(panel).findByTestId("assistant-import-source");
    expect(importSource.textContent).toContain("lab_drivers.ImportedInstrument");
    expect(importSource.textContent).toContain("cannot control hardware");

    fireEvent.change(within(panel).getByLabelText("Endpoint name"), { target: { value: "Bluefors rack PC" } });
    fireEvent.change(within(panel).getByLabelText("Endpoint URL"), { target: { value: "http://192.168.1.20:3000" } });
    fireEvent.click(within(panel).getByText("Add endpoint"));
    await within(panel).findByText("Bluefors rack PC");
  });

  it("WEL-8E shows the newest Station revision and its control-unblock actions without exposing an older ready revision", async () => {
    const newest = {
      ...fixturePromotedStation(),
      stationId: "qdst_current_corrected",
      name: "Current corrected QDB Station",
      profileHash: "sha256:same-qdb-station-yaml",
      origin: "promotion" as const,
      driverProbe: {
        status: "observed",
        drivers: [],
        trustedImportCompletion: false,
      } as DesktopStationSummary["driverProbe"],
      drivers: fixturePromotedStation().drivers?.map((driver) => ({ ...driver, probeStatus: "observed" as const })),
      promotion: {
        ...fixturePromotedStation().promotion!,
        stationId: "qdst_current_corrected",
        stationRevisionId: "f".repeat(64),
        promotedAt: "2026-08-14T09:00:00.000Z",
      },
    } satisfies DesktopStationSummary;
    const older = {
      ...newest,
      stationId: "qdst_older_ready",
      name: "Older QDB Station",
      controlReadiness: "ready" as const,
      executionTrustStatus: "authorized" as const,
      driverProbe: undefined,
      promotion: {
        schemaVersion: "qdevbot.station-promotion/2" as const,
        stationId: "qdst_older_ready",
        stationRevisionId: "a".repeat(64),
        manifestSha256: "b".repeat(64),
        runtimeFingerprintHash: "c".repeat(64),
        qcodesValidatedHash: "d".repeat(64),
        providerResolved: true,
        promotedAt: "2026-08-13T09:00:00.000Z",
        userDriverCodeExecuted: false as const,
        controlReadiness: "ready" as const,
        executionTrustStatus: "authorized" as const,
        executionAuthorizationId: "older-authorization",
        executionAuthoritySha256: "e".repeat(64),
      },
    } satisfies DesktopStationSummary;
    await renderWelcome(0, [fixtureStations()[0]!, older, newest]);
    fireEvent.click(screen.getByTestId("action-stations"));
    const panel = await screen.findByTestId("welcome-stations");
    const currentRow = await within(panel).findByTestId("station-qdst_current_corrected");

    expect(within(panel).queryByTestId("station-qdst_older_ready")).toBeNull();
    const nextStep = within(currentRow).getByTestId("station-next-step-qdst_current_corrected");
    expect(nextStep.textContent).toContain("cannot control instruments yet");
    const trustAction = within(nextStep).getByTestId("station-trust-primary-qdst_current_corrected");
    expect(trustAction.closest("details")).toBeNull();
    expect(within(nextStep).getByTestId("station-probe-primary-qdst_current_corrected").textContent).toBe(
      "Re-run isolated driver check",
    );

    fireEvent.click(within(panel).getByTestId("station-toggle-previous-revisions"));
    const oldRow = await within(panel).findByTestId("station-qdst_older_ready");
    expect(oldRow.textContent).toContain("previous revision");
  });

  it("WEL-8D locks Station import immediately so a double submit creates one Station", async () => {
    const { transport } = await renderWelcome(20);
    const requests = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("action-stations"));
    const panel = await screen.findByTestId("welcome-stations");
    fireEvent.click(within(panel).getByTestId("station-peer-import"));
    fireEvent.change(within(panel).getByLabelText("Station file path"), {
      target: { value: "/Users/scientist/stations/squid-lab/station.yaml" },
    });
    const submit = within(panel).getByTestId("import-station-submit");

    fireEvent.click(submit);
    fireEvent.click(submit);

    await within(panel).findByTestId("assistant-import-source");
    expect(requests.mock.calls.filter(([request]) => request.method === "station.import")).toHaveLength(1);
  });

  it("WEL-8A prepares an imported profile from exact reviewed bindings without exposing an editable model", async () => {
    const { store, transport } = await renderWelcome();
    const requests = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("action-stations"));
    const panel = await screen.findByTestId("welcome-stations");
    fireEvent.click(within(panel).getByTestId("station-peer-import"));
    fireEvent.change(within(panel).getByLabelText("Station file path"), {
      target: { value: "/Users/scientist/stations/import-bound/station.yaml" },
    });
    fireEvent.click(within(panel).getByText("Import"));
    await within(panel).findByTestId("assistant-import-source");
    expect(within(panel).getByTestId("assistant-import-migration-status").textContent).toContain("waiting-for-drivers");

    await act(async () => {
      await store.wizardStage({
        sourceOrigin: "imported",
        sourceFileName: "lab_drivers.py",
        source: "class ImportedInstrument:\n    def __init__(self, name, **kwargs):\n        pass\n",
        moduleName: "lab_drivers",
        className: "ImportedInstrument",
        dependencies: [],
        evidence: { manufacturer: "Example", model: "Imported", transport: "other" },
      });
    });
    const attachmentId = store.getState().assistant.wizard.attachments[0]!.attachment.attachmentId;
    await act(async () => {
      await store.wizardConfirmReview(attachmentId);
    });
    await waitFor(() => expect(within(panel).getByTestId("assistant-import-migration-status").textContent).toContain("ready"));

    fireEvent.click(within(panel).getByTestId("assistant-continue"));
    await within(panel).findByTestId("model-import-locked");
    expect(within(panel).queryByTestId("model-add-form")).toBeNull();
    const apply = requests.mock.calls.find(([request]) => request.method === "station.assistant.import.migration.apply")?.[0];
    expect(apply?.payload).toMatchObject({ bindings: [expect.objectContaining({ importedDriverType: "lab_drivers.ImportedInstrument" })] });
    expect(apply?.payload).not.toHaveProperty("model");
    expect(apply?.payload).toHaveProperty("controlDescriptor", null);
  });

  it("WEL-8b does not initialize the advanced Station YAML assistant while its disclosure is closed", async () => {
    const { transport } = await renderWelcome();
    const requests = vi.spyOn(transport, "request");
    requests.mockClear();

    fireEvent.click(screen.getByTestId("action-stations"));
    await screen.findByTestId("welcome-stations");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(requests.mock.calls.some(([request]) => request.method === "station.assistant.catalog")).toBe(false);
    expect(screen.queryByTestId("station-builder")).toBeNull();
  });

  it("WEL-9 old-style stacked forms are gone: sections toggle progressively", async () => {
    await renderWelcome();
    fireEvent.click(screen.getByTestId("action-open"));
    await screen.findByTestId("open-project-form");
    fireEvent.click(screen.getByTestId("action-open"));
    expect(screen.queryByTestId("open-project-form")).toBeNull();
  });

  it("WEL-10 Station import is discoverable and fills its path from the native picker", async () => {
    await renderWelcome(25);
    fireEvent.click(screen.getByTestId("action-stations"));
    const panel = await screen.findByTestId("welcome-stations");
    fireEvent.click(within(panel).getByTestId("station-peer-import"));
    fireEvent.click(within(panel).getByTestId("import-browse"));
    const input = (await within(panel).findByLabelText("Station file path")) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("/Users/scientist/stations/squid-lab/station.yaml"));

    fireEvent.change(within(panel).getByLabelText("Import station name"), { target: { value: "Picked Station" } });
    fireEvent.click(within(panel).getByText("Import"));
    await within(panel).findByText("Picked Station");
    const source = await within(panel).findByTestId("assistant-import-source");
    const draftId = within(panel).getByTestId("assistant-draft-identity").textContent;
    expect(source).toBeTruthy();
    fireEvent.click(within(panel).getByTestId("assistant-exit"));
    const continueButton = within(panel).getAllByText("Continue setup…").at(-1)! as HTMLButtonElement;
    fireEvent.click(continueButton);
    expect(continueButton.disabled).toBe(true);
    expect(continueButton.textContent).toBe("Opening setup…");
    await within(panel).findByTestId("assistant-import-source");
    expect(within(panel).getByTestId("assistant-draft-identity").textContent).toBe(draftId);
    await waitFor(() => {
      expect(document.activeElement).toBe(within(panel).getByTestId("station-assistant-heading"));
    });
  });

  it("WEL-12 Station detail uses the exact payload and never presents a registry summary as live health", async () => {
    const { transport } = await renderWelcome();
    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("action-stations"));
    const panel = await screen.findByTestId("welcome-stations");
    const row = await within(panel).findByTestId("station-station-sim-01");
    expect(within(row).getByTestId("station-registry-health-station-sim-01").textContent).toContain(
      "registry: healthy · not live",
    );
    expect(within(row).getByTitle("Registry summary only — not a live connection indicator").className).not.toContain("qdb-dot--ok");

    fireEvent.click(within(row).getByTestId("station-detail-open-station-sim-01"));
    const detail = await within(row).findByTestId("station-detail-station-sim-01");
    const registry = await within(detail).findByTestId("station-detail-registry");
    expect(registry.textContent).toContain("registry-summary");
    expect(registry.textContent).toContain("liveVerified: false");
    expect(registry.textContent).toContain("not proof that instruments are connected, online, or healthy now");
    const live = within(detail).getByTestId("station-detail-live");
    expect(live.textContent).toContain("Project context required");
    expect(within(live).getByTestId("station-detail-project-guide").textContent).toContain("Open or create a Project");

    const call = requestSpy.mock.calls.find(([request]) => request.method === "station.detail.get");
    expect(call?.[0].payload).toEqual({ stationId: "station-sim-01" });
  });

  it("WEL-13 an active Project can run the real project-scoped health RPC from detail", async () => {
    const { transport } = await renderBooted();
    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("nav-home"));
    await screen.findByTestId("recent-projects");
    fireEvent.click(screen.getByTestId("action-stations"));
    const panel = await screen.findByTestId("welcome-stations");
    const row = within(panel).getByTestId("station-station-sim-01");
    fireEvent.click(within(row).getByTestId("station-detail-open-station-sim-01"));
    const detail = await within(row).findByTestId("station-detail-station-sim-01");
    fireEvent.click(within(detail).getByTestId("station-detail-check-station-sim-01"));
    await screen.findByTestId("agent-pane");
    const healthCall = requestSpy.mock.calls.find(([request]) => request.method === "station.health");
    expect(healthCall?.[0].payload).toEqual({
      projectId: "proj-fixture-0001",
      stationId: "station-sim-01",
      allowIdentityQueries: false,
    });
  });

  it("WEL-14 Station detail error accepts no stale data and reconnects in place", async () => {
    const { transport } = await renderWelcome();
    transport.nextStationDetailFailure = "Station detail service disconnected.";
    fireEvent.click(screen.getByTestId("action-stations"));
    const panel = await screen.findByTestId("welcome-stations");
    const row = within(panel).getByTestId("station-station-sim-01");
    fireEvent.click(within(row).getByTestId("station-detail-open-station-sim-01"));
    const error = await within(row).findByTestId("station-detail-error");
    expect(error.textContent).toContain("service disconnected");
    expect(within(row).queryByTestId("station-detail-registry")).toBeNull();
    fireEvent.click(within(error).getByText("Reconnect & retry"));
    await within(row).findByTestId("station-detail-registry");
  });

  it("WEL-15 a late Station detail response cannot replace the newer selection", async () => {
    const { transport, store } = await renderWelcome();
    const originalRequest = transport.request.bind(transport);
    let release!: () => void;
    let firstReady!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const ready = new Promise<void>((resolve) => { firstReady = resolve; });
    let held = false;
    vi.spyOn(transport, "request").mockImplementation(async (request) => {
      const response = await originalRequest(request);
      if (request.method === "station.detail.get" && !held) {
        held = true;
        firstReady();
        await gate;
      }
      return response;
    });

    fireEvent.click(screen.getByTestId("action-stations"));
    const panel = await screen.findByTestId("welcome-stations");
    fireEvent.click(within(panel).getByTestId("station-detail-open-station-sim-01"));
    await ready;
    fireEvent.click(within(panel).getByTestId("station-detail-open-station-real-02"));
    const current = await within(panel).findByTestId("station-detail-station-real-02");
    expect((await within(current).findByTestId("station-detail-registry")).textContent).toContain("Registry summary: degraded");
    release();
    await waitFor(() => {
      expect(store.getState().stationDetail.stationId).toBe("station-real-02");
      expect(store.getState().stationDetail.detail?.station.stationId).toBe("station-real-02");
    });
  });

  it("NAV-4 every workspace exposes an obvious back-to-home control and discoverable Station flows", async () => {
    // Workspace topbar.
    await renderBooted();
    expect(screen.getByTestId("nav-home")).toBeTruthy();
    expect(screen.getByTestId("nav-close-project")).toBeTruthy();
    // Back home: Station create/import one action away, keyboard reachable.
    fireEvent.click(screen.getByTestId("nav-home"));
    await screen.findByTestId("recent-projects");
    expect(screen.getByTestId("action-stations")).toBeTruthy();
    // Settings carries a back control too.
    fireEvent.click(screen.getByTestId("open-settings"));
    await screen.findByTestId("settings-back");
  });
});
